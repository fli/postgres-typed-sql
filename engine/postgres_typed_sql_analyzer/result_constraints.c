#include "postgres.h"

#include "access/table.h"
#include "fmgr.h"
#include "optimizer/optimizer.h"
#include "utils/memutils.h"
#include "utils/rel.h"

#include "null_evaluation.h"

PG_FUNCTION_INFO_V1(postgres_typed_sql_column_check_not_null);

typedef struct CachedCheck
{
  char *ccbin;
  Size length;
  Node *expression;
} CachedCheck;

typedef struct RelationChecks
{
  MemoryContext context;
  Oid relid;
  int count;
  CachedCheck checks[FLEXIBLE_ARRAY_MEMBER];
} RelationChecks;

static bool
check_changed(const CachedCheck *check, const char *ccbin, Size length)
{
  const char *cached = check->ccbin;

  if (cached == NULL)
    return false;
  if (check->length != length)
    return true;

  /* Constant-size comparisons compile to unaligned word loads in WebAssembly. */
  while (length >= sizeof(uint64))
  {
    if (memcmp(cached, ccbin, sizeof(uint64)) != 0)
      return true;
    cached += sizeof(uint64);
    ccbin += sizeof(uint64);
    length -= sizeof(uint64);
  }
  return memcmp(cached, ccbin, length) != 0;
}

/* A catalog scan visits several attributes of the same relation. Keep only
 * the decoded trees in the calling expression's context. Relcache pointers
 * can expire between calls, even when the relation OID hasn't changed. */
static Node *
decoded_check(FmgrInfo *flinfo, Oid relid, const TupleConstr *constraints,
              int index)
{
  RelationChecks *cache = flinfo->fn_extra;
  const char *ccbin = constraints->check[index].ccbin;
  Size length = strlen(ccbin);
  CachedCheck *check;

  if (cache == NULL || cache->relid != relid || cache->count != constraints->num_check ||
      check_changed(&cache->checks[index], ccbin, length))
  {
    MemoryContext context;

    if (cache == NULL)
      context = AllocSetContextCreate(flinfo->fn_mcxt, "Result CHECK expressions",
                                      ALLOCSET_SMALL_SIZES);
    else
    {
      context = cache->context;
      flinfo->fn_extra = NULL;
      MemoryContextReset(context);
    }
    cache = MemoryContextAllocZero(context, offsetof(RelationChecks, checks) +
                                  constraints->num_check * sizeof(CachedCheck));
    cache->context = context;
    cache->relid = relid;
    cache->count = constraints->num_check;
    flinfo->fn_extra = cache;
  }

  check = &cache->checks[index];
  if (check->ccbin == NULL)
  {
    MemoryContext previous = MemoryContextSwitchTo(cache->context);
    char *copy = palloc(length + 1);

    memcpy(copy, ccbin, length + 1);
    check->expression = stringToNode(copy);
    check->ccbin = copy;
    check->length = length;
    MemoryContextSwitchTo(previous);
  }
  return check->expression;
}

/* A scan may include descendants, so only inherited CHECKs establish a
 * relation-wide result fact. UNKNOWN satisfies CHECK and is not a proof. */
Datum
postgres_typed_sql_column_check_not_null(PG_FUNCTION_ARGS)
{
  Oid relid = PG_GETARG_OID(0);
  int attnum = PG_GETARG_INT32(1);
  Relation relation = table_open(relid, AccessShareLock);
  TupleDesc descriptor = RelationGetDescr(relation);
  TupleConstr *constraints = descriptor->constr;
  bool rejects_null = false;
  int index;

  if (attnum > 0 && attnum <= descriptor->natts && constraints != NULL)
  {
    for (index = 0; index < constraints->num_check; index++)
    {
      const ConstrCheck *constraint = &constraints->check[index];
      Node *check;
      PtsNullEvaluation evaluation;

      if (!constraint->ccenforced || !constraint->ccvalid ||
          constraint->ccnoinherit || constraint->ccbin == NULL)
        continue;
      check = decoded_check(fcinfo->flinfo, relid, constraints, index);
      if (contain_mutable_functions(check))
        continue;
      evaluation = pts_check_null_evaluation(check, (AttrNumber) attnum);
      if (evaluation.evaluation_safe &&
          evaluation.proof == PTS_NULL_PROOF_FALSE)
      {
        rejects_null = true;
        break;
      }
    }
  }
  table_close(relation, AccessShareLock);
  PG_RETURN_BOOL(rejects_null);
}
