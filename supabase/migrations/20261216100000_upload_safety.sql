-- Keeping malicious files out of storage.
--
-- 1. Every bucket takes only the file types and sizes it needs (upload_rules.js has the same list; the app and the scan
--    worker use it). Storage refuses anything else, so HTML, SVG, scripts and programs can't be stored at all.
-- 2. Every new or replaced file is queued in file_scans. Until the scan worker (file_scanner.js, on the AWS backend
--    host, with ClamAV) has checked its bytes and found no malware, only the person who uploaded it can open it.
--    A file that fails is moved to the private quarantine bucket, where nobody but the service can reach it, so a
--    mistaken block can be undone; its row stays as the record of why.
-- 3. Files stored before this change are queued too, but stay readable while they wait. One that breaks the type rules
--    (an old SVG logo, say) is only flagged for review, never moved: the rules are new, the file isn't.
--
-- Public buckets (logos, avatars, training) are served by their public link without these checks, so a file there is
-- reachable for the seconds before its scan; their type limits are what protect them meanwhile.

create table if not exists public.file_scans (
  bucket_id text not null,
  object_name text not null,
  owner uuid,
  -- pending: waiting; clean: no problem found; blocked: moved to quarantine; flagged: an older file that breaks the
  -- type rules, kept; error: could not be scanned after several tries (see reason)
  status text not null default 'pending' check (status in ('pending', 'clean', 'blocked', 'flagged', 'error')),
  -- false for files stored before scanning began: they stay readable while queued
  gate boolean not null default true,
  -- goes up each time the file is replaced, so a scan of the old content can't mark the new content clean
  generation integer not null default 0,
  attempts integer not null default 0,
  claimed_until timestamptz,
  reason text,
  created_at timestamptz not null default now(),
  scanned_at timestamptz,
  primary key (bucket_id, object_name)
);

create index if not exists file_scans_queue on public.file_scans (gate desc, created_at) where status = 'pending';

-- only the service (the scan worker) reads or writes it; people see a file's status through file_scan_status()
alter table public.file_scans enable row level security;
revoke all on public.file_scans from public, anon, authenticated;
grant all on public.file_scans to service_role;

-- Whether a file may be read, updated or removed by the signed-in person, as far as scanning goes (the bucket's own
-- policies still decide who may at all). A file with no row was never queued: allowed, as before.
create or replace function public.file_scan_allows(p_bucket text, p_name text, p_owner uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case s.status
      when 'clean' then true
      when 'flagged' then true
      when 'blocked' then false
      when 'error' then not s.gate
      else not s.gate or (p_owner is not null and p_owner = (select auth.uid()))
    end
    from public.file_scans s
    where s.bucket_id = p_bucket and s.object_name = p_name), true);
$$;
revoke all on function public.file_scan_allows(text, text, uuid) from public;
grant execute on function public.file_scan_allows(text, text, uuid) to anon, authenticated, service_role;

-- A file's scan status for the app, to say "still being checked" or "removed" instead of "not found".
-- Paths hold random ids, and this says nothing but the status.
create or replace function public.file_scan_status(p_bucket text, p_name text)
returns text language sql stable security definer set search_path = '' as $$
  select status from public.file_scans where bucket_id = p_bucket and object_name = p_name;
$$;
revoke all on function public.file_scan_status(text, text) from public, anon;
grant execute on function public.file_scan_status(text, text) to authenticated, service_role;

-- Queues a new or replaced file, and forgets a removed one (except a blocked one: its row is the record).
create or replace function public.queue_file_scan()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    delete from public.file_scans where bucket_id = old.bucket_id and object_name = old.name and status <> 'blocked';
    return old;
  end if;
  if new.bucket_id = 'quarantine' then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    -- storage also updates rows for other reasons; only a new name or new content needs a scan
    if new.bucket_id = old.bucket_id and new.name = old.name
       and (to_jsonb(new) -> 'metadata') is not distinct from (to_jsonb(old) -> 'metadata')
       and (to_jsonb(new) -> 'version') is not distinct from (to_jsonb(old) -> 'version') then
      return new;
    end if;
    if new.bucket_id <> old.bucket_id or new.name <> old.name then
      delete from public.file_scans where bucket_id = old.bucket_id and object_name = old.name and status <> 'blocked';
    end if;
  end if;
  insert into public.file_scans (bucket_id, object_name, owner, status, gate)
  values (new.bucket_id, new.name, new.owner, 'pending', true)
  on conflict (bucket_id, object_name) do update
    set owner = excluded.owner, status = 'pending', gate = true, generation = public.file_scans.generation + 1,
        attempts = 0, claimed_until = null, reason = null, scanned_at = null, created_at = now();
  return new;
end $$;
revoke all on function public.queue_file_scan() from public, anon, authenticated;

-- The worker takes a few files at a time; two workers never take the same one. New uploads go before older files.
create or replace function public.claim_file_scans(p_limit integer default 5)
returns setof public.file_scans language sql security definer set search_path = '' as $$
  update public.file_scans s
     set claimed_until = now() + interval '10 minutes', attempts = s.attempts + 1
   where (s.bucket_id, s.object_name) in (
     select q.bucket_id, q.object_name from public.file_scans q
      where q.status = 'pending' and (q.claimed_until is null or q.claimed_until < now())
      order by q.gate desc, q.created_at
      limit greatest(1, least(coalesce(p_limit, 5), 50))
      for update skip locked)
  returning s.*;
$$;
revoke all on function public.claim_file_scans(integer) from public, anon, authenticated;
grant execute on function public.claim_file_scans(integer) to service_role;

-- The worker's result. 'retry' (ClamAV unreachable, say) waits longer each time, and gives up as 'error' after 5 tries.
-- Applies only if the file wasn't replaced meanwhile (same generation); returns whether it applied.
create or replace function public.finish_file_scan(p_bucket text, p_name text, p_generation integer, p_status text, p_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_done boolean;
begin
  if p_status not in ('clean', 'blocked', 'flagged', 'retry') then
    raise exception 'unknown scan result: %', p_status;
  end if;
  update public.file_scans s
     set status = case when p_status <> 'retry' then p_status when s.attempts >= 5 then 'error' else 'pending' end,
         reason = left(p_reason, 500),
         claimed_until = case when p_status = 'retry' and s.attempts < 5
                              then now() + make_interval(mins => least(60, power(2, s.attempts)::integer)) end,
         scanned_at = case when p_status = 'retry' and s.attempts < 5 then null else now() end
   where s.bucket_id = p_bucket and s.object_name = p_name and s.generation = p_generation and s.status = 'pending'
  returning true into v_done;
  return coalesce(v_done, false);
end $$;
revoke all on function public.finish_file_scan(text, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.finish_file_scan(text, text, integer, text, text) to service_role;

do $$
begin
  if to_regclass('storage.objects') is null then
    return;
  end if;

  -- where blocked files go: no policies, so only the service can reach them
  insert into storage.buckets (id, name, public) values ('quarantine', 'quarantine', false)
  on conflict (id) do update set public = false;

  if exists (select 1 from information_schema.columns
             where table_schema = 'storage' and table_name = 'buckets' and column_name = 'allowed_mime_types') then
    -- the same lists as upload_rules.js (tests/upload_rules.test.ts compares them)
    execute $u$
      update storage.buckets b set file_size_limit = r.size, allowed_mime_types = r.types
      from (values
        ('documents', 20971520, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']),
        ('expense-receipts', 20971520, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']),
        ('leave-documents', 20971520, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']),
        ('resumes', 5242880, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
        ('interview-transcripts', 209715200, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain', 'text/vtt', 'application/x-subrip', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/ogg', 'video/webm']),
        ('employee-contracts', 20971520, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
        ('task-attachments', 262144000, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'text/plain', 'application/zip', 'video/mp4', 'video/quicktime', 'video/webm', 'audio/mpeg', 'audio/mp4']),
        ('chat-attachments', 26214400, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'text/plain', 'text/csv', 'application/zip']),
        ('work-files', 10485760, array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']),
        ('signatures', 1048576, array['image/png']),
        ('generated-documents', 20971520, array['application/pdf']),
        ('loan-forms', 20971520, array['application/pdf']),
        ('payslip-pdfs', 10485760, array['application/pdf']),
        ('employeeavatar', 5242880, array['image/jpeg', 'image/png', 'image/webp']),
        ('company-logo', 2097152, array['image/jpeg', 'image/png', 'image/webp']),
        ('training-documents', 52428800, array['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']),
        ('training-videos', 524288000, array['video/mp4', 'video/webm', 'image/jpeg', 'image/png', 'image/webp']),
        ('business-documents', 10485760, array['application/pdf', 'image/jpeg', 'image/png'])
      ) as r(id, size, types)
      where b.id = r.id
    $u$;
  end if;

  drop trigger if exists queue_file_scan on storage.objects;
  create trigger queue_file_scan after insert or update or delete on storage.objects
    for each row execute function public.queue_file_scan();

  -- Restrictive: added to every bucket's own policies, never widening them. Inserts aren't covered: a new file is
  -- queued by the trigger and gated from then on.
  drop policy if exists file_scan_gate_select on storage.objects;
  drop policy if exists file_scan_gate_update on storage.objects;
  drop policy if exists file_scan_gate_delete on storage.objects;
  create policy file_scan_gate_select on storage.objects as restrictive for select to anon, authenticated
    using (public.file_scan_allows(bucket_id, name, owner));
  create policy file_scan_gate_update on storage.objects as restrictive for update to anon, authenticated
    using (public.file_scan_allows(bucket_id, name, owner));
  create policy file_scan_gate_delete on storage.objects as restrictive for delete to anon, authenticated
    using (public.file_scan_allows(bucket_id, name, owner));

  -- files already stored: scanned in the background, readable meanwhile
  insert into public.file_scans (bucket_id, object_name, owner, status, gate, created_at)
  select o.bucket_id, o.name, o.owner, 'pending', false, now()
    from storage.objects o
   where o.bucket_id <> 'quarantine'
  on conflict (bucket_id, object_name) do nothing;
end $$;

notify pgrst, 'reload schema';
