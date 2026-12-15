#include "postgres.h"
#include "access/htup_details.h"
#include "catalog/pg_type.h"
#include "nodes/nodeFuncs.h"
#include "optimizer/clauses.h"
#include "parser/parsetree.h"
#include "utils/hsearch.h"
#include "utils/builtins.h"
#include "utils/lsyscache.h"
#include "utils/syscache.h"
#include "dml_lineage.h"
#include "null_admission.h"
#include "null_evaluation.h"
#include "query_scope.h"

typedef struct DmlParameterTargetKey
{
  int param_id;
  Oid target_relid;
  AttrNumber target_attnum;
  Oid target_type_oid;
  PtsNullAdmission target_null_admission;
  bool direct_assignment;
} DmlParameterTargetKey;

typedef enum LineageWorkKind
{
  LINEAGE_WORK_EXPR,
  LINEAGE_WORK_QUERY_OUTPUT,
  LINEAGE_WORK_SET_OPERATION
} LineageWorkKind;

typedef struct LineageVisitKey
{
  LineageWorkKind kind;
  const Query *query;
  const Node *node;
  AttrNumber output_attnum;
  PtsNullAdmission null_admission;
  Oid domain_oid;
  bool value_preserving;
  bool null_propagating;
  bool unconditional;
} LineageVisitKey;

typedef struct LineageWorkItem
{
  LineageWorkKind kind;
  const PtsQueryScope *scope;
  const Node *node;
  AttrNumber output_attnum;
  PtsNullAdmission null_admission;
  Oid domain_oid;
  bool value_preserving;
  bool null_propagating;
  bool unconditional;
  struct LineageWorkItem *next;
} LineageWorkItem;

typedef struct LineageWorkQueue
{
  LineageWorkItem *head;
  LineageWorkItem *tail;
} LineageWorkQueue;

typedef struct DmlLineageContext
{
  List **facts_list;
  Oid target_relid;
  AttrNumber target_attnum;
  HTAB *facts;
  PtsNullAdmissionAnalysis *null_admission_analysis;
  HTAB *visited;
  const List *target_list;
  const List *match_full_foreign_keys;
  const PtsDmlWriteEnforcement *enforcement;
  bool requires_existing_row;
} DmlLineageContext;

static const Node *
unwrap_direct_assignment_expr(DmlLineageContext *context, const Node *expr,
                              PtsNullAdmission *null_admission,
                              bool *direct_assignment, Oid *domain_oid)
{
  const Node *current = expr;

  while (current != NULL)
  {
    switch (nodeTag(current))
    {
      case T_RelabelType:
        current = (const Node *) ((const RelabelType *) current)->arg;
        break;
      case T_CoerceViaIO:
        *direct_assignment = false;
        current = (const Node *) ((const CoerceViaIO *) current)->arg;
        break;
      case T_CollateExpr:
        current = (const Node *) ((const CollateExpr *) current)->arg;
        break;
      case T_ArrayCoerceExpr:
        *direct_assignment = false;
        current = (const Node *) ((const ArrayCoerceExpr *) current)->arg;
        break;
      case T_ConvertRowtypeExpr:
        *direct_assignment = false;
        current = (const Node *) ((const ConvertRowtypeExpr *) current)->arg;
        break;
      case T_CoerceToDomain:
      {
        const CoerceToDomain *coerce = (const CoerceToDomain *) current;

        if (pts_type_null_admission(context->null_admission_analysis,
                                    coerce->resulttype) != PTS_NULL_ADMITS)
          *domain_oid = coerce->resulttype;
        *null_admission = pts_combine_null_admission(
          *null_admission,
          pts_type_null_admission(context->null_admission_analysis,
                                  coerce->resulttype));
        current = (const Node *) coerce->arg;
        break;
      }
      case T_FuncExpr:
      {
        const FuncExpr *function = (const FuncExpr *) current;

        if (function->funcretset ||
            (function->funcformat != COERCE_EXPLICIT_CAST &&
             function->funcformat != COERCE_IMPLICIT_CAST) ||
            list_length(function->args) != 1 || !func_strict(function->funcid))
        {
          return current;
        }
        *direct_assignment = false;
        current = (const Node *) linitial(function->args);
        break;
      }
      default:
        return current;
    }
  }

  return NULL;
}

static void
append_dml_parameter_target(DmlLineageContext *context, int param_id,
                            PtsNullAdmission path_admission,
                            bool value_preserving, bool null_propagating,
                            bool unconditional, Oid domain_oid)
{
  HeapTuple tuple;
  Form_pg_attribute attribute;
  DmlParameterTargetKey lookup_key;
  Oid type_oid;
  PtsNullAdmission target_admission;
  bool direct_assignment;
  bool write_identity;
  bool found;
  List *reasons = NIL;

  if (!OidIsValid(context->target_relid) || context->target_attnum <= 0 || param_id <= 0)
  {
    return;
  }
  tuple = SearchSysCache2(ATTNUM, ObjectIdGetDatum(context->target_relid),
                          Int16GetDatum(context->target_attnum));
  if (!HeapTupleIsValid(tuple))
  {
    return;
  }

  attribute = (Form_pg_attribute) GETSTRUCT(tuple);
  if (attribute->attisdropped)
  {
    ReleaseSysCache(tuple);
    return;
  }

  type_oid = attribute->atttypid;
  write_identity = pts_dml_write_has_structural_assignment_identity(context->enforcement);
  target_admission = null_propagating ? path_admission : PTS_NULL_UNKNOWN;
  if (null_propagating && OidIsValid(domain_oid))
    reasons = list_concat(reasons, list_copy(pts_type_null_reasons(
      context->null_admission_analysis, domain_oid)));
  if (null_propagating && write_identity && attribute->attnotnull)
  {
    target_admission = PTS_NULL_REJECTS;
    reasons = pts_add_null_reason(reasons,
      unconditional && !context->requires_existing_row ? "target_not_null" : "conditional_required_nonnull",
      psprintf("%s.%s %s NULL", quote_qualified_identifier(get_namespace_name(get_rel_namespace(context->target_relid)), get_rel_name(context->target_relid)),
               quote_identifier(NameStr(attribute->attname)), unconditional && !context->requires_existing_row ? "does not allow" : "may receive"), -1);
  }
  if (null_propagating && write_identity)
  {
    reasons = list_concat(reasons, list_copy(pts_column_check_null_reasons(
      context->null_admission_analysis, context->target_relid, context->target_attnum)));
    reasons = list_concat(reasons, list_copy(pts_type_null_reasons(
      context->null_admission_analysis, type_oid)));
    target_admission = pts_combine_null_admission(
      target_admission,
      pts_column_check_null_admission(context->null_admission_analysis,
                                  context->target_relid, context->target_attnum));
    target_admission = pts_combine_null_admission(
      target_admission,
      pts_type_null_admission(context->null_admission_analysis, type_oid));
    target_admission = pts_combine_null_admission(
      target_admission,
      pts_match_full_null_admission(context->match_full_foreign_keys,
                                context->target_list, param_id,
                                context->target_attnum, &reasons));
  }
  if (!pts_dml_write_has_complete_target_null_constraints(context->enforcement))
  {
    reasons = list_concat(reasons, list_copy(pts_dml_write_null_reasons(context->enforcement)));
    if (target_admission != PTS_NULL_REJECTS)
      target_admission = PTS_NULL_UNKNOWN;
  }
  if ((!unconditional || context->requires_existing_row) && target_admission == PTS_NULL_REJECTS)
  {
    ListCell *reason_cell;
    List *conditional_reasons = NIL;
    foreach(reason_cell, reasons)
    {
      const PtsNullAdmissionReason *reason = lfirst(reason_cell);
      if (strcmp(reason->code, "target_not_null") == 0 ||
          strcmp(reason->code, "domain_not_null") == 0 ||
          strcmp(reason->code, "check_rejects") == 0 ||
          strcmp(reason->code, "required_nonnull") == 0)
        conditional_reasons = pts_add_null_reason(conditional_reasons,
          "conditional_required_nonnull", psprintf("conditional write: %s", reason->message), -1);
      else
        conditional_reasons = lappend(conditional_reasons, (void *) reason);
    }
    reasons = conditional_reasons;
    if (context->requires_existing_row)
      reasons = pts_add_null_reason(reasons, "conditional_required_nonnull",
        "UPDATE may affect no rows", -1);
    target_admission = PTS_NULL_UNKNOWN;
  }
  direct_assignment = value_preserving && unconditional && write_identity;

  memset(&lookup_key, 0, sizeof(lookup_key));
  lookup_key.param_id = param_id;
  lookup_key.target_relid = context->target_relid;
  lookup_key.target_attnum = context->target_attnum;
  lookup_key.target_type_oid = type_oid;
  lookup_key.target_null_admission = target_admission;
  lookup_key.direct_assignment = direct_assignment;
  hash_search(context->facts, &lookup_key, HASH_ENTER, &found);
  if (found)
  {
    ReleaseSysCache(tuple);
    return;
  }

  {
    PtsDmlLineageFact *fact = palloc0(sizeof(PtsDmlLineageFact));

    fact->param_id = param_id;
    fact->target_relid = context->target_relid;
    fact->target_attnum = context->target_attnum;
    fact->target_type_oid = type_oid;
    fact->admission = target_admission;
    fact->direct_assignment = direct_assignment;
    if (target_admission != PTS_NULL_ADMITS && reasons == NIL)
      reasons = pts_add_null_reason(reasons, "write_unresolved",
        psprintf("NULL behavior for write to %s.%s is unresolved",
                 quote_qualified_identifier(get_namespace_name(get_rel_namespace(context->target_relid)), get_rel_name(context->target_relid)), quote_identifier(NameStr(attribute->attname))), -1);
    fact->reasons = reasons;
    *context->facts_list = lappend(*context->facts_list, fact);
  }

  ReleaseSysCache(tuple);
}

static void
enqueue_lineage_work(DmlLineageContext *context, LineageWorkQueue *work,
                     LineageWorkKind kind, const PtsQueryScope *scope,
                     const Node *node, AttrNumber output_attnum,
                     PtsNullAdmission null_admission,
                     bool value_preserving, bool null_propagating,
                     bool unconditional, Oid domain_oid)
{
  LineageVisitKey key;
  LineageWorkItem *item;
  bool found;

  if (scope == NULL || node == NULL)
  {
    return;
  }

  memset(&key, 0, sizeof(key));
  key.kind = kind;
  key.query = scope->query;
  key.node = node;
  key.output_attnum = output_attnum;
  key.null_admission = null_admission;
  key.domain_oid = domain_oid;
  key.value_preserving = value_preserving;
  key.null_propagating = null_propagating;
  key.unconditional = unconditional;
  hash_search(context->visited, &key, HASH_ENTER, &found);
  if (found)
  {
    return;
  }

  item = palloc(sizeof(LineageWorkItem));
  item->kind = kind;
  item->scope = scope;
  item->node = node;
  item->output_attnum = output_attnum;
  item->null_admission = null_admission;
  item->domain_oid = domain_oid;
  item->value_preserving = value_preserving;
  item->null_propagating = null_propagating;
  item->unconditional = unconditional;
  item->next = NULL;
  if (work->tail == NULL)
  {
    work->head = item;
  }
  else
  {
    work->tail->next = item;
  }
  work->tail = item;
}

typedef struct UnknownLineageWalkerContext
{
  DmlLineageContext *lineage;
  LineageWorkQueue *work;
  const PtsQueryScope *scope;
} UnknownLineageWalkerContext;

static bool
enqueue_unknown_lineage_walker(Node *node, void *walker_context)
{
  UnknownLineageWalkerContext *context = (UnknownLineageWalkerContext *) walker_context;

  if (node == NULL)
  {
    return false;
  }
  if (IsA(node, Param))
  {
    const Param *param = (const Param *) node;

    if (param->paramkind == PARAM_EXTERN)
    {
      append_dml_parameter_target(context->lineage, param->paramid,
                                  PTS_NULL_UNKNOWN, false, false, false, InvalidOid);
    }
    return false;
  }
  if (IsA(node, Var))
  {
    enqueue_lineage_work(context->lineage, context->work, LINEAGE_WORK_EXPR,
                         context->scope, node, 0, PTS_NULL_UNKNOWN,
                         false, false, false, InvalidOid);
    return false;
  }
  if (IsA(node, Query))
  {
    PtsQueryScope *query_scope = pts_make_query_scope((const Query *) node, context->scope);
    UnknownLineageWalkerContext query_context = {
      context->lineage,
      context->work,
      query_scope
    };

    return query_tree_walker((Query *) node, enqueue_unknown_lineage_walker,
                             &query_context, 0);
  }
  return expression_tree_walker(node, enqueue_unknown_lineage_walker,
                                walker_context);
}

static void
append_direct_parameter_targets(DmlLineageContext *context, const PtsQueryScope *scope,
                                const Node *expr, PtsNullAdmission null_admission,
                                bool unconditional)
{
  LineageWorkQueue work = {NULL, NULL};

  enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR, scope, expr, 0,
                       null_admission, true, true, unconditional, InvalidOid);

  while (work.head != NULL)
  {
    LineageWorkItem *item = work.head;

    work.head = item->next;
    if (work.head == NULL)
    {
      work.tail = NULL;
    }

    if (item->kind == LINEAGE_WORK_QUERY_OUTPUT)
    {
      const TargetEntry *target;
      bool unconditional = item->unconditional &&
                           pts_query_output_is_unconditional(item->scope);

      if (item->scope->query->setOperations != NULL)
      {
        enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                             item->scope, item->scope->query->setOperations,
                             item->output_attnum, item->null_admission,
                             item->value_preserving, item->null_propagating,
                             unconditional, item->domain_oid);
      }
      else
      {
        target = pts_target_entry_by_resno(item->scope->query->targetList,
                                           item->output_attnum);
        if (target != NULL)
        {
          enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR, item->scope,
                               (const Node *) target->expr, 0, item->null_admission,
                               item->value_preserving, item->null_propagating,
                               unconditional, item->domain_oid);
        }
      }
      pfree(item);
      continue;
    }

    if (item->kind == LINEAGE_WORK_SET_OPERATION)
    {
      if (IsA(item->node, SetOperationStmt))
      {
        const SetOperationStmt *set = (const SetOperationStmt *) item->node;

        switch (set->op)
        {
          case SETOP_UNION:
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->larg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, item->unconditional, item->domain_oid);
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->rarg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, item->unconditional, item->domain_oid);
            break;
          case SETOP_INTERSECT:
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->larg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, false, item->domain_oid);
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->rarg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, false, item->domain_oid);
            break;
          case SETOP_EXCEPT:
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->larg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, false, item->domain_oid);
            break;
          case SETOP_NONE:
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->larg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, false, item->domain_oid);
            enqueue_lineage_work(context, &work, LINEAGE_WORK_SET_OPERATION,
                                 item->scope, set->rarg, item->output_attnum,
                                 item->null_admission, item->value_preserving,
                                 item->null_propagating, false, item->domain_oid);
            break;
        }
      }
      else if (IsA(item->node, RangeTblRef))
      {
        const RangeTblRef *reference = (const RangeTblRef *) item->node;

        if (reference->rtindex > 0 &&
            reference->rtindex <= list_length(item->scope->query->rtable))
        {
          const RangeTblEntry *rte = rt_fetch(reference->rtindex,
                                              item->scope->query->rtable);

          if (rte->rtekind == RTE_SUBQUERY && rte->subquery != NULL)
          {
            PtsQueryScope *child_scope = pts_make_query_scope(rte->subquery, item->scope);

            enqueue_lineage_work(context, &work, LINEAGE_WORK_QUERY_OUTPUT,
                                 child_scope, (const Node *) rte->subquery,
                                 item->output_attnum, item->null_admission,
                                 item->value_preserving, item->null_propagating,
                                 item->unconditional, item->domain_oid);
          }
        }
      }
      pfree(item);
      continue;
    }

    if (item->kind == LINEAGE_WORK_EXPR)
    {
      PtsNullAdmission item_admission = item->null_admission;
      bool value_preserving = item->value_preserving;
      Oid domain_oid = item->domain_oid;
      const Node *unwrapped = unwrap_direct_assignment_expr(context, item->node,
                                                            &item_admission,
                                                            &value_preserving, &domain_oid);

      if (unwrapped != NULL && IsA(unwrapped, Param))
      {
        const Param *param = (const Param *) unwrapped;

        if (param->paramkind == PARAM_EXTERN)
        {
          append_dml_parameter_target(context, param->paramid, item_admission,
                                      value_preserving, item->null_propagating,
                                      item->unconditional, domain_oid);
        }
      }
      else if (unwrapped != NULL && IsA(unwrapped, Var))
      {
        const Var *var = (const Var *) unwrapped;
        const PtsQueryScope *variable_scope = pts_query_scope_at_level(item->scope,
                                                                var->varlevelsup);

        if (var->varnullingrels != NULL)
        {
          value_preserving = false;
        }

        if (variable_scope != NULL && var->varno > 0 &&
            var->varno <= list_length(variable_scope->query->rtable))
        {
          const RangeTblEntry *rte = rt_fetch(var->varno, variable_scope->query->rtable);

          if (variable_scope->query->onConflict != NULL &&
              var->varno == variable_scope->query->onConflict->exclRelIndex)
          {
            if (var->varattno > 0)
            {
              const TargetEntry *insert_target = pts_target_entry_by_resno(
                variable_scope->query->targetList, var->varattno);

              if (insert_target != NULL)
              {
                enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR,
                                     variable_scope,
                                     (const Node *) insert_target->expr,
                                     0, item_admission, false,
                                     item->null_propagating, false, domain_oid);
              }
            }
            else if (var->varattno == InvalidAttrNumber)
            {
              ListCell *target_cell;

              foreach(target_cell, variable_scope->query->targetList)
              {
                const TargetEntry *insert_target =
                  lfirst_node(TargetEntry, target_cell);
                UnknownLineageWalkerContext walker_context = {
                  context,
                  &work,
                  variable_scope
                };

                if (!insert_target->resjunk)
                {
                  enqueue_unknown_lineage_walker(
                    (Node *) insert_target->expr, &walker_context);
                }
              }
            }
          }
          else if (var->varattno > 0 && rte->rtekind == RTE_VALUES)
          {
            ListCell *row_cell;

            foreach(row_cell, rte->values_lists)
            {
              const List *row = (const List *) lfirst(row_cell);

              if (var->varattno <= list_length(row))
              {
                enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR,
                                     variable_scope,
                                     (const Node *) list_nth(row, var->varattno - 1),
                                     0, item_admission, value_preserving,
                                     item->null_propagating, item->unconditional, domain_oid);
              }
            }
          }
          else if (var->varattno > 0 && rte->rtekind == RTE_SUBQUERY &&
                   rte->subquery != NULL)
          {
            PtsQueryScope *child_scope = pts_make_query_scope(rte->subquery, variable_scope);

            enqueue_lineage_work(context, &work, LINEAGE_WORK_QUERY_OUTPUT,
                                 child_scope, (const Node *) rte->subquery,
                                 var->varattno, item_admission,
                                 value_preserving, item->null_propagating,
                                 item->unconditional, domain_oid);
          }
          else if (var->varattno > 0 && rte->rtekind == RTE_CTE)
          {
            const PtsQueryScope *owner_scope = pts_query_scope_at_level(variable_scope,
                                                                 rte->ctelevelsup);
            const CommonTableExpr *cte = owner_scope == NULL
                                           ? NULL
                                           : pts_cte_by_name(owner_scope->query, rte->ctename);
            const Query *cte_query = cte == NULL ? NULL : (const Query *) cte->ctequery;

            if (cte_query != NULL)
            {
              PtsQueryScope *cte_scope = pts_make_query_scope(cte_query, owner_scope);

              enqueue_lineage_work(context, &work, LINEAGE_WORK_QUERY_OUTPUT,
                                   cte_scope, (const Node *) cte_query,
                                   var->varattno, item_admission,
                                   value_preserving, item->null_propagating,
                                   item->unconditional, domain_oid);
            }
          }
          else if (var->varattno > 0 && rte->rtekind == RTE_JOIN &&
                   var->varattno <= list_length(rte->joinaliasvars))
          {
            enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR,
                                 variable_scope,
                                 (const Node *) list_nth(rte->joinaliasvars,
                                                        var->varattno - 1),
                                 0, item_admission, value_preserving,
                                 item->null_propagating, item->unconditional, domain_oid);
          }
          else if (var->varattno > 0 && rte->rtekind == RTE_GROUP &&
                   var->varattno <= list_length(rte->groupexprs))
          {
            enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR,
                                 variable_scope,
                                 (const Node *) list_nth(rte->groupexprs,
                                                        var->varattno - 1),
                                 0, item_admission, value_preserving,
                                 item->null_propagating, item->unconditional, domain_oid);
          }
          else if (var->varattno == InvalidAttrNumber &&
                   (rte->rtekind == RTE_VALUES ||
                    rte->rtekind == RTE_JOIN ||
                    rte->rtekind == RTE_GROUP))
          {
            const Node *payload = rte->rtekind == RTE_VALUES
                                    ? (const Node *) rte->values_lists
                                    : rte->rtekind == RTE_JOIN
                                        ? (const Node *) rte->joinaliasvars
                                        : (const Node *) rte->groupexprs;
            UnknownLineageWalkerContext walker_context = {
              context,
              &work,
              variable_scope
            };

            enqueue_unknown_lineage_walker((Node *) payload,
                                            &walker_context);
          }
          else if (var->varattno == InvalidAttrNumber &&
                   rte->rtekind == RTE_SUBQUERY && rte->subquery != NULL)
          {
            UnknownLineageWalkerContext walker_context = {
              context,
              &work,
              variable_scope
            };

            enqueue_unknown_lineage_walker(
              (Node *) rte->subquery, &walker_context);
          }
          else if (var->varattno == InvalidAttrNumber &&
                   rte->rtekind == RTE_CTE)
          {
            const PtsQueryScope *owner_scope = pts_query_scope_at_level(
              variable_scope, rte->ctelevelsup);
            const CommonTableExpr *cte = owner_scope == NULL
                                           ? NULL
                                           : pts_cte_by_name(owner_scope->query,
                                                         rte->ctename);

            if (cte != NULL && cte->ctequery != NULL &&
                IsA(cte->ctequery, Query))
            {
              UnknownLineageWalkerContext walker_context = {
                context,
                &work,
                owner_scope
              };

              enqueue_unknown_lineage_walker(cte->ctequery,
                                              &walker_context);
            }
          }
          else if (rte->rtekind == RTE_FUNCTION)
          {
            ListCell *function_cell;

            foreach(function_cell, rte->functions)
            {
              const RangeTblFunction *function =
                lfirst_node(RangeTblFunction, function_cell);
              UnknownLineageWalkerContext walker_context = {
                context,
                &work,
                variable_scope
              };

              enqueue_unknown_lineage_walker(function->funcexpr,
                                              &walker_context);
            }
          }
          else if (rte->rtekind == RTE_TABLEFUNC && rte->tablefunc != NULL)
          {
            UnknownLineageWalkerContext walker_context = {
              context,
              &work,
              variable_scope
            };

            enqueue_unknown_lineage_walker((Node *) rte->tablefunc,
                                            &walker_context);
          }
        }
      }
      else if (unwrapped != NULL && IsA(unwrapped, CaseExpr))
      {
        const CaseExpr *case_expr = (const CaseExpr *) unwrapped;
        ListCell *cell;
        bool include_default = true;
        UnknownLineageWalkerContext condition_context = {
          context, &work, item->scope
        };

        /* Conditions change which value is written: they cannot inherit a
         * nullable target's admission. Result arms can, without claiming a
         * direct assignment or unconditional rejection. */
        enqueue_unknown_lineage_walker((Node *) case_expr->arg,
                                        &condition_context);
        foreach(cell, case_expr->args)
        {
          const CaseWhen *when = lfirst_node(CaseWhen, cell);
          PtsNullEvaluation condition = pts_check_parameter_null_evaluation(
            (const Node *) when->expr, 0, NULL);

          if (condition.evaluation_safe &&
              (condition.proof == PTS_NULL_PROOF_FALSE ||
               condition.proof == PTS_NULL_PROOF_NULL))
            continue;

          enqueue_unknown_lineage_walker((Node *) when->expr,
                                          &condition_context);
          enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR, item->scope,
                               (const Node *) when->result, 0, item_admission,
                               false, item->null_propagating, false, domain_oid);
          if (condition.evaluation_safe && condition.proof == PTS_NULL_PROOF_TRUE)
          {
            include_default = false;
            break;
          }
        }
        if (include_default)
          enqueue_lineage_work(context, &work, LINEAGE_WORK_EXPR, item->scope,
                               (const Node *) case_expr->defresult, 0,
                               item_admission, false, item->null_propagating,
                               false, domain_oid);
      }
      else if (unwrapped != NULL)
      {
        UnknownLineageWalkerContext walker_context = {
          context,
          &work,
          item->scope
        };

        enqueue_unknown_lineage_walker((Node *) unwrapped, &walker_context);
      }
    }
    pfree(item);
  }
}

static void
collect_targets_from_list(List **facts_list, const PtsQueryScope *scope,
                         const List *target_list, Oid target_relid,
                         bool unconditional, bool requires_existing_row,
                         const PtsDmlWriteEnforcement *enforcement,
                         HTAB *facts,
                         PtsNullAdmissionAnalysis *null_admission_analysis)
{
  ListCell *cell;

  foreach(cell, target_list)
  {
    const TargetEntry *target = lfirst_node(TargetEntry, cell);

    if (!target->resjunk && target->resno > 0)
    {
      HASHCTL visited_control;
      DmlLineageContext context;

      memset(&visited_control, 0, sizeof(visited_control));
      visited_control.hcxt = CurrentMemoryContext;
      visited_control.keysize = sizeof(LineageVisitKey);
      visited_control.entrysize = sizeof(LineageVisitKey);
      context.facts_list = facts_list;
      context.target_relid = target_relid;
      context.target_attnum = target->resno;
      context.facts = facts;
      context.null_admission_analysis = null_admission_analysis;
      context.target_list = target_list;
      context.match_full_foreign_keys =
        pts_dml_write_match_full_foreign_keys(enforcement);
      context.enforcement = enforcement;
      context.requires_existing_row = requires_existing_row;
      context.visited = hash_create("typed SQL DML lineage visits", 32,
                                    &visited_control,
                                    HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
      append_direct_parameter_targets(&context, scope, (const Node *) target->expr,
                                      PTS_NULL_ADMITS, unconditional);
      hash_destroy(context.visited);
    }
  }
}

List *
pts_collect_dml_lineage(const Query *query)
{
  const RangeTblEntry *target_rte = NULL;
  Oid target_relid = InvalidOid;
  List *lineage = NIL;
  HASHCTL fact_control;
  HTAB *facts;
  PtsNullAdmissionAnalysis *null_admission_analysis;
  PtsQueryScope scope = {query, NULL};

  memset(&fact_control, 0, sizeof(fact_control));
  fact_control.hcxt = CurrentMemoryContext;
  fact_control.keysize = sizeof(DmlParameterTargetKey);
  fact_control.entrysize = sizeof(DmlParameterTargetKey);
  facts = hash_create("typed SQL DML parameter target facts", 32,
                      &fact_control,
                      HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
  null_admission_analysis = pts_create_null_admission_analysis();

  if (query->resultRelation > 0 && query->resultRelation <= list_length(query->rtable))
  {
    target_rte = rt_fetch(query->resultRelation, query->rtable);
    target_relid = target_rte->relid;
  }

  if (OidIsValid(target_relid) &&
      (query->commandType == CMD_INSERT || query->commandType == CMD_UPDATE))
  {
    PtsDmlWriteEnforcement *enforcement =
      pts_inspect_dml_write_enforcement(query, target_rte, query->commandType);

    collect_targets_from_list(&lineage, &scope, query->targetList, target_relid,
                             query->commandType == CMD_UPDATE ||
                             (query->commandType == CMD_INSERT &&
                              pts_query_output_is_unconditional(&scope)),
                             query->commandType == CMD_UPDATE, enforcement, facts, null_admission_analysis);
    pts_release_dml_write_enforcement(enforcement);
  }

  if (OidIsValid(target_relid) && query->onConflict != NULL &&
      query->onConflict->action == ONCONFLICT_UPDATE)
  {
    PtsDmlWriteEnforcement *enforcement =
      pts_inspect_dml_write_enforcement(query, target_rte, CMD_UPDATE);

    collect_targets_from_list(&lineage, &scope,
                             query->onConflict->onConflictSet,
                             target_relid, false, true, enforcement, facts,
                             null_admission_analysis);
    pts_release_dml_write_enforcement(enforcement);
  }

  if (OidIsValid(target_relid) && query->commandType == CMD_MERGE)
  {
    ListCell *cell;
    PtsDmlWriteEnforcement *insert_enforcement =
      pts_inspect_dml_write_enforcement(query, target_rte, CMD_INSERT);
    PtsDmlWriteEnforcement *update_enforcement =
      pts_inspect_dml_write_enforcement(query, target_rte, CMD_UPDATE);
    foreach(cell, query->mergeActionList)
    {
      const MergeAction *action = lfirst_node(MergeAction, cell);

      if (action->commandType == CMD_INSERT)
      {
        collect_targets_from_list(&lineage, &scope, action->targetList,
                                 target_relid, false, false, insert_enforcement, facts,
                                 null_admission_analysis);
      }
      else if (action->commandType == CMD_UPDATE)
      {
        collect_targets_from_list(&lineage, &scope, action->targetList,
                                 target_relid, false, true, update_enforcement, facts,
                                 null_admission_analysis);
      }
    }
    pts_release_dml_write_enforcement(insert_enforcement);
    pts_release_dml_write_enforcement(update_enforcement);
  }

  pts_destroy_null_admission_analysis(null_admission_analysis);
  hash_destroy(facts);
  return lineage;
}
