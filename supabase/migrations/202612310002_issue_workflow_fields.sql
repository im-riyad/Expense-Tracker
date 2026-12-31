-- Extend private engineering issues into a practical bug-tracking workflow.
alter table public.developer_issues
  add column if not exists priority text not null default 'normal'
    check (priority in ('low','normal','high','urgent')),
  add column if not exists component text not null default ''
    check (char_length(component) <= 100),
  add column if not exists environment text not null default ''
    check (char_length(environment) <= 160),
  add column if not exists app_version text not null default ''
    check (char_length(app_version) <= 40),
  add column if not exists reproduction_steps text not null default ''
    check (char_length(reproduction_steps) <= 8000),
  add column if not exists expected_result text not null default ''
    check (char_length(expected_result) <= 4000),
  add column if not exists actual_result text not null default ''
    check (char_length(actual_result) <= 4000),
  add column if not exists assignee text not null default ''
    check (char_length(assignee) <= 120),
  add column if not exists resolution text not null default ''
    check (char_length(resolution) <= 8000);

create index if not exists developer_issues_priority_status_idx
  on public.developer_issues (priority, status, created_at desc);
