-- @validateBeforeCommit
update public.widgets
set label = :new_label
where code = :code
returning id
