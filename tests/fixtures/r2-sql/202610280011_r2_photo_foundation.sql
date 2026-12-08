-- LOCAL ONLY. Requires 0001-0003. Do not apply hosted without owner approval.
-- Trusted machine must be provisioned separately by a privileged administrator.
begin;

create table pos_private.r2_photo_machine (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null unique references auth.users(id)
);
create table pos_private.r2_photo_requests (
  request_id uuid primary key,
  shop_id uuid not null,
  product_id uuid not null,
  actor_id uuid not null,
  expected_version uuid,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  byte_size integer not null check (byte_size between 1 and 2097152),
  state text not null default 'pending' check (state in ('pending','committed','rejected')),
  committed_attempt uuid,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (shop_id,product_id) references public.products(shop_id,id),
  foreign key (shop_id,actor_id) references public.shop_memberships(shop_id,user_id),
  unique (shop_id,product_id,request_id),
  unique (request_id,shop_id,actor_id),
  check ((state='committed') = (committed_attempt is not null))
);
create index r2_photo_requests_shop_state on pos_private.r2_photo_requests(shop_id,state,created_at);
create index r2_photo_requests_actor_created on pos_private.r2_photo_requests(shop_id,actor_id,created_at);
create table pos_private.r2_photo_attempts (
  attempt_id uuid primary key,
  request_id uuid not null references pos_private.r2_photo_requests(request_id),
  object_key text not null unique,
  state text not null default 'issued' check (state in ('issued','committed','retired','abandoned','cleared')),
  created_at timestamptz not null default clock_timestamp(),
  unique (request_id,attempt_id)
);
create unique index r2_photo_one_issued_per_request on pos_private.r2_photo_attempts(request_id) where state='issued';
create index r2_photo_attempts_created_at on pos_private.r2_photo_attempts(created_at,request_id);
alter table pos_private.r2_photo_requests add constraint r2_committed_attempt_fk
  foreign key (request_id,committed_attempt) references pos_private.r2_photo_attempts(request_id,attempt_id);
create table public.r2_product_photos (
  shop_id uuid not null,
  product_id uuid not null,
  version uuid not null unique,
  attempt_id uuid not null unique references pos_private.r2_photo_attempts(attempt_id),
  primary key (shop_id,product_id),
  foreign key (shop_id,product_id) references public.products(shop_id,id),
  foreign key (version,attempt_id) references pos_private.r2_photo_attempts(request_id,attempt_id),
  foreign key (shop_id,product_id,version) references pos_private.r2_photo_requests(shop_id,product_id,request_id)
);
-- Limits are configured only by a privileged administrator. One count per
-- physical attempt, not per logical request. Unknowns never age out.
create table pos_private.r2_photo_capacity (
  singleton boolean primary key default true check (singleton),
  shop_limit integer not null default 200 check (shop_limit > 0),
  bucket_limit integer not null default 4200 check (bucket_limit > 0)
);
insert into pos_private.r2_photo_capacity(singleton) values(true);
create table pos_private.r2_photo_cleanup (
  attempt_id uuid primary key references pos_private.r2_photo_attempts(attempt_id),
  successor_request uuid not null unique references pos_private.r2_photo_requests(request_id),
  actor_id uuid not null,
  shop_id uuid not null,
  state text not null default 'pending' check (state in ('pending','accepted')),
  created_at timestamptz not null default clock_timestamp(),
  accepted_at timestamptz,
  foreign key (successor_request,shop_id,actor_id) references pos_private.r2_photo_requests(request_id,shop_id,actor_id),
  check ((state='accepted') = (accepted_at is not null))
);
revoke all on pos_private.r2_photo_machine, pos_private.r2_photo_requests,
  pos_private.r2_photo_attempts, pos_private.r2_photo_capacity,
  pos_private.r2_photo_cleanup from public,anon,authenticated;
alter table public.r2_product_photos enable row level security;
revoke all on public.r2_product_photos from public,anon,authenticated;
grant select on public.r2_product_photos to authenticated;
create policy r2_photo_member_read on public.r2_product_photos for select to authenticated using (public.is_shop_member(shop_id));

-- Both paths lock the auth row BEFORE the shared advisory lock. The FK later
-- takes KEY SHARE, which conflicts with FOR UPDATE, but not NO KEY UPDATE.
-- create_shop already takes this row FOR UPDATE before inserting membership.
-- READ COMMITTED is required so the check after a wait has a fresh snapshot;
-- refuse snapshot-isolation modes rather than assume stale snapshots are safe.
create function pos_private.r2_machine_guard() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Machine membership guard requires READ COMMITTED' using errcode='25001';
  end if;
  perform id from auth.users where id=new.user_id for update;
  if not found then raise exception 'Auth user unavailable' using errcode='23503'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text, 62531012));
  if tg_table_schema='pos_private' then
    if exists (select 1 from public.shop_memberships where user_id=new.user_id) then
      raise exception 'Machine cannot be a shop member' using errcode='23514'; end if;
  else
    if exists (select 1 from pos_private.r2_photo_machine where user_id=new.user_id) then
      raise exception 'Machine cannot be a shop member' using errcode='23514'; end if;
  end if;
  return new;
end $$;
create trigger r2_machine_config_guard before insert or update of user_id on pos_private.r2_photo_machine
  for each row execute function pos_private.r2_machine_guard();
create trigger r2_machine_membership_guard before insert or update of user_id on public.shop_memberships
  for each row execute function pos_private.r2_machine_guard();
revoke all on function pos_private.r2_machine_guard() from public,anon,authenticated;

-- Claims/user_metadata are not machine configuration. Share-lock the config so
-- privileged rotation/removal waits for a machine transaction to finish.
create function pos_private.r2_require_machine() returns void language plpgsql set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'Machine identity required' using errcode='42501'; end if;
  perform user_id from pos_private.r2_photo_machine where user_id=auth.uid() for share;
  if not found or exists (select 1 from public.shop_memberships where user_id=auth.uid()) then
    raise exception 'Machine identity required' using errcode='42501';
  end if;
end $$;

-- Machine operations first lock the machine configuration SHARE.
-- Reserve/begin/finalize lock membership SHARE -> shop SHARE -> optional shop
-- quota advisory lock -> product UPDATE -> request UPDATE -> attempt UPDATE.
-- Abandon intentionally omits membership so a revoked actor can be abandoned;
-- cleanup operates only on terminal retired attempts. A preliminary request read is
-- only a locator; it is re-read under lock and immutable binding is rechecked.
-- Core revoke_staff holds target membership UPDATE, so it serializes with this.
create function public.reserve_r2_photo(p_shop_id uuid,p_product_id uuid,p_request_id uuid,p_expected_version uuid,p_digest text,p_byte_size integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_actor uuid; v_request pos_private.r2_photo_requests%rowtype; v_current uuid;
begin
  -- Counts after the per-shop advisory wait must see prior commits, even if
  -- the caller acquired a transaction snapshot before entering this function.
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Photo reservation requires READ COMMITTED' using errcode='25001';
  end if;
  v_actor := pos_private.lock_member(p_shop_id);
  if p_request_id is null or p_product_id is null or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
     or p_byte_size is null or p_byte_size not between 1 and 2097152 then
    raise exception 'Invalid request' using errcode='22023';
  end if;
  perform id from public.shops where id=p_shop_id for share;
  -- Serialize this shop’s quota checks without blocking core revocation, which
  -- takes shop SHARE before the target membership UPDATE. Hash collisions
  -- only serialize unrelated shops; they cannot weaken the quota.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_shop_id::text, 62531011));
  perform id from public.products where shop_id=p_shop_id and id=p_product_id for update;
  if not found then raise exception 'Product unavailable' using errcode='42501'; end if;
  select * into v_request from pos_private.r2_photo_requests where request_id=p_request_id for update;
  if found then
    if v_request.shop_id is distinct from p_shop_id or v_request.product_id is distinct from p_product_id
       or v_request.actor_id is distinct from v_actor or v_request.expected_version is distinct from p_expected_version
       or v_request.digest is distinct from p_digest or v_request.byte_size is distinct from p_byte_size then
      raise exception 'Request conflict' using errcode='23505';
    end if;
    if v_request.state='committed' then return jsonb_build_object('state','committed','product',p_product_id,'version',p_request_id); end if;
    if v_request.state<>'pending' or v_request.created_at <= clock_timestamp()-interval '24 hours' then
      raise exception 'Request expired or rejected' using errcode='23505';
    end if;
  end if;
  select version into v_current from public.r2_product_photos where shop_id=p_shop_id and product_id=p_product_id;
  if v_current is distinct from p_expected_version then raise exception 'Photo changed' using errcode='23505'; end if;
  if v_request.request_id is null then
    if (select count(*) from pos_private.r2_photo_requests where shop_id=p_shop_id and state='pending' and created_at>clock_timestamp()-interval '24 hours') >= 100 then
      raise exception 'Photo reservation limit reached' using errcode='23514';
    end if;
    if (select count(*) from pos_private.r2_photo_requests where shop_id=p_shop_id and created_at>clock_timestamp()-interval '24 hours') >= 200 then
      raise exception 'Daily photo reservation limit reached' using errcode='23514';
    end if;
    if (select count(*) from pos_private.r2_photo_requests where shop_id=p_shop_id and actor_id=v_actor and state='pending' and created_at>clock_timestamp()-interval '24 hours') >= 5 then
      raise exception 'Actor pending photo reservation limit reached' using errcode='23514';
    end if;
    if (select count(*) from pos_private.r2_photo_requests where shop_id=p_shop_id and actor_id=v_actor and created_at>clock_timestamp()-interval '24 hours') >= 20 then
      raise exception 'Actor daily photo reservation limit reached' using errcode='23514';
    end if;
    insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,expected_version,digest,byte_size)
      values(p_request_id,p_shop_id,p_product_id,v_actor,p_expected_version,p_digest,p_byte_size);
  end if;
  return jsonb_build_object('state','pending');
end $$;

create function public.begin_r2_photo_attempt(p_request_id uuid,p_attempt_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r pos_private.r2_photo_requests%rowtype; v_current uuid; v_actor uuid; v_key text;
begin
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id;
  if not found or p_attempt_id is null then raise exception 'Request unavailable' using errcode='42501'; end if;
  begin
    v_actor:=pos_private.lock_member(r.shop_id);
  exception when insufficient_privilege then
    raise exception 'Request unavailable' using errcode='42501';
  end;
  if v_actor<>r.actor_id then raise exception 'Request unavailable' using errcode='42501'; end if;
  perform id from public.shops where id=r.shop_id for share;
  -- A post-wait fresh snapshot is required for serialized capacity checks.
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Photo capacity requires READ COMMITTED' using errcode='25001'; end if;
  -- Global capacity lock before shop quota lock everywhere both are needed.
  perform pg_catalog.pg_advisory_xact_lock(62531013::bigint);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(r.shop_id::text, 62531011));
  perform id from public.products where shop_id=r.shop_id and id=r.product_id for update;
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id for update;
  if not found or r.actor_id is distinct from v_actor or r.state<>'pending' or r.created_at<=clock_timestamp()-interval '24 hours' then
    raise exception 'Request unavailable' using errcode='42501'; end if;
  select version into v_current from public.r2_product_photos where shop_id=r.shop_id and product_id=r.product_id;
  if v_current is distinct from r.expected_version then raise exception 'Photo changed' using errcode='23505'; end if;
  if (select count(*) from pos_private.r2_photo_attempts where request_id=r.request_id)>=10 then
    raise exception 'Attempt limit reached' using errcode='23514'; end if;
  if (select count(*) from pos_private.r2_photo_attempts a join pos_private.r2_photo_requests q on q.request_id=a.request_id
      where q.shop_id=r.shop_id and a.created_at>clock_timestamp()-interval '24 hours')>=200 then
    raise exception 'Daily photo attempt limit reached' using errcode='23514'; end if;
  if (select count(*) from pos_private.r2_photo_attempts a join pos_private.r2_photo_requests q on q.request_id=a.request_id
      where q.shop_id=r.shop_id and q.actor_id=v_actor and a.created_at>clock_timestamp()-interval '24 hours')>=30 then
    raise exception 'Actor daily photo attempt limit reached' using errcode='23514'; end if;
  if (select count(*) from pos_private.r2_photo_attempts a
      left join pos_private.r2_photo_cleanup c on c.attempt_id=a.attempt_id
      where a.state <> 'cleared' and not (a.state='retired' and coalesce(c.state,'')='accepted')) >=
      (select bucket_limit from pos_private.r2_photo_capacity where singleton) then
    raise exception 'Photo bucket capacity reached' using errcode='23514'; end if;
  if (select count(*) from pos_private.r2_photo_attempts a
      join pos_private.r2_photo_requests q on q.request_id=a.request_id
      left join pos_private.r2_photo_cleanup c on c.attempt_id=a.attempt_id
      where q.shop_id=r.shop_id and a.state <> 'cleared'
        and not (a.state='retired' and coalesce(c.state,'')='accepted')) >=
      (select shop_limit from pos_private.r2_photo_capacity where singleton) then
    raise exception 'Photo shop capacity reached' using errcode='23514'; end if;
  -- Same product/request row locks as finalize: an older issued key is fenced
  -- before the new key is issued. Rollback restores it if insertion fails.
  update pos_private.r2_photo_attempts set state='abandoned'
    where request_id=r.request_id and state='issued';
  v_key:=r.shop_id::text||'/'||r.product_id::text||'/'||p_attempt_id::text;
  -- No conflict handler: an attempt/key is NEVER reissued, including same request.
  insert into pos_private.r2_photo_attempts(attempt_id,request_id,object_key) values(p_attempt_id,r.request_id,v_key);
  return jsonb_build_object('attempt',p_attempt_id,'key',v_key);
end $$;

-- UID is necessary, not proof of user intent or R2 bytes. The trusted application
-- MUST finalize only the attempt it registered for this authenticated user's own
-- server-normalized and verified upload, after a confirmed exact-key PUT.
create function public.finalize_r2_photo(p_request_id uuid,p_attempt_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r pos_private.r2_photo_requests%rowtype; a pos_private.r2_photo_attempts%rowtype; old_photo public.r2_product_photos%rowtype; v_role text;
begin
  perform pos_private.r2_require_machine();
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  -- Equivalent to lock_member, but for recorded actor, not machine auth.uid().
  select role into v_role from public.shop_memberships where shop_id=r.shop_id and user_id=r.actor_id and is_active for share;
  if v_role is null then raise exception 'Active shop membership required' using errcode='42501'; end if;
  perform id from public.shops where id=r.shop_id for share;
  perform id from public.products where shop_id=r.shop_id and id=r.product_id for update;
  if not found then raise exception 'Product unavailable' using errcode='42501'; end if;
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id for update;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  select * into a from pos_private.r2_photo_attempts where attempt_id=p_attempt_id and request_id=p_request_id for update;
  if not found then raise exception 'Attempt unavailable' using errcode='42501'; end if;
  if r.state='committed' then
    if r.committed_attempt is distinct from p_attempt_id then raise exception 'Attempt conflict' using errcode='23505'; end if;
    return jsonb_build_object('product',r.product_id,'version',r.request_id);
  end if;
  if r.state<>'pending' or a.state<>'issued' or r.created_at<=clock_timestamp()-interval '24 hours'
     or a.created_at<=clock_timestamp()-interval '15 minutes' then
    raise exception 'Attempt expired or terminal' using errcode='23505'; end if;
  select * into old_photo from public.r2_product_photos where shop_id=r.shop_id and product_id=r.product_id;
  if old_photo.version is distinct from r.expected_version then raise exception 'Photo changed' using errcode='23505'; end if;
  update pos_private.r2_photo_attempts set state='committed' where attempt_id=p_attempt_id;
  update pos_private.r2_photo_requests set state='committed',committed_attempt=p_attempt_id where request_id=p_request_id;
  insert into public.r2_product_photos(shop_id,product_id,version,attempt_id)
  values(r.shop_id,r.product_id,r.request_id,p_attempt_id)
  on conflict (shop_id,product_id) do update set version=excluded.version,attempt_id=excluded.attempt_id;
  if old_photo.attempt_id is not null then
    update pos_private.r2_photo_attempts set state='retired' where attempt_id=old_photo.attempt_id and state='committed';
    if not found then raise exception 'Predecessor not committed' using errcode='23514'; end if;
    insert into pos_private.r2_photo_cleanup(attempt_id,successor_request,actor_id,shop_id) values(old_photo.attempt_id,r.request_id,r.actor_id,r.shop_id);
  end if;
  return jsonb_build_object('product',r.product_id,'version',r.request_id);
end $$;

create function public.abandon_r2_photo_attempt(p_request_id uuid,p_attempt_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r pos_private.r2_photo_requests%rowtype; a pos_private.r2_photo_attempts%rowtype;
begin
  perform pos_private.r2_require_machine();
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  perform id from public.shops where id=r.shop_id for share;
  perform id from public.products where shop_id=r.shop_id and id=r.product_id for update;
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id for update;
  select * into a from pos_private.r2_photo_attempts where attempt_id=p_attempt_id and request_id=p_request_id for update;
  if not found or a.state not in ('issued','abandoned') then raise exception 'Attempt terminal' using errcode='23505'; end if;
  if a.state='issued' then update pos_private.r2_photo_attempts set state='abandoned' where attempt_id=p_attempt_id; end if;
  return jsonb_build_object('state','abandoned');
end $$;

-- There is no client-supplied key and no enqueue RPC. Only the exact retired
-- predecessor may enter this queue, atomically with the replacement transaction.
-- A trusted machine worker MUST fetch the exact SQL queue internally, delete
-- that exact returned key, confirm success/absence, THEN acknowledge its returned
-- attempt. Never accept a user-supplied key, selection, or acknowledgement.
-- User receipt: no physical identifier is disclosed, only to the owning active actor.
create function public.r2_photo_cleanup_status(p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r pos_private.r2_photo_requests%rowtype; v_actor uuid; v_state text;
begin
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  begin
    v_actor:=pos_private.lock_member(r.shop_id);
  exception when insufficient_privilege then
    raise exception 'Request unavailable' using errcode='42501';
  end;
  if r.actor_id is distinct from v_actor or r.state <> 'committed' then
    raise exception 'Request unavailable' using errcode='42501'; end if;
  select state into v_state from pos_private.r2_photo_cleanup where successor_request=r.request_id
    and actor_id=v_actor and shop_id=r.shop_id;
  return jsonb_build_object('state',coalesce(v_state,'none'), 'product',r.product_id, 'version',r.request_id);
end $$;

-- Machine fetch is request-specific. Server must first authenticate the user
-- and call status with their JWT; never accept the key or attempt from a user.
create function public.r2_photo_cleanup_for_request(p_request_id uuid, p_actor_id uuid, p_shop_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a pos_private.r2_photo_attempts%rowtype;
begin
  perform pos_private.r2_require_machine();
  select t.* into a from pos_private.r2_photo_cleanup c
    join pos_private.r2_photo_attempts t on t.attempt_id=c.attempt_id
    join pos_private.r2_photo_requests r on r.request_id=c.successor_request
    join public.shop_memberships m on m.shop_id=r.shop_id and m.user_id=r.actor_id and m.is_active
    where c.successor_request=p_request_id and c.actor_id=p_actor_id and c.shop_id=p_shop_id
      and r.actor_id=p_actor_id and r.shop_id=p_shop_id and r.state='committed'
      and c.state='pending' and t.state='retired'
      and not exists (select 1 from public.r2_product_photos p where p.attempt_id=t.attempt_id);
  if not found then return null; end if;
  return jsonb_build_object('attempt',a.attempt_id,'key',a.object_key);
end $$;
create function public.accept_r2_photo_cleanup(p_attempt_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c pos_private.r2_photo_cleanup%rowtype;
begin
  perform pos_private.r2_require_machine();
  perform pg_catalog.pg_advisory_xact_lock(62531013::bigint);
  select * into c from pos_private.r2_photo_cleanup where attempt_id=p_attempt_id for update;
  if not found or not exists (select 1 from pos_private.r2_photo_attempts where attempt_id=p_attempt_id and state='retired')
     or exists (select 1 from public.r2_product_photos where attempt_id=p_attempt_id) then
    raise exception 'Cleanup unavailable' using errcode='42501'; end if;
  if c.state='pending' then update pos_private.r2_photo_cleanup set state='accepted',accepted_at=clock_timestamp() where attempt_id=p_attempt_id; end if;
  return jsonb_build_object('state','accepted');
end $$;
-- Privileged operator only, after independently proving no writer can ever
-- arrive and exact key is absent. Note is an audit record, not proof.
create table pos_private.r2_photo_reconciliation (
  attempt_id uuid primary key references pos_private.r2_photo_attempts(attempt_id),
  approved_by name not null, note text not null check(length(note)>=20),
  approved_at timestamptz not null default clock_timestamp()
);
revoke all on pos_private.r2_photo_reconciliation from public,anon,authenticated;
create function pos_private.reconcile_r2_photo_absent(p_attempt uuid,p_note text) returns void
language plpgsql set search_path='' as $$
begin
  if p_note is null or length(p_note)<20 then raise exception 'Evidence note required' using errcode='22023'; end if;
  perform pg_catalog.pg_advisory_xact_lock(62531013::bigint);
  update pos_private.r2_photo_attempts set state='cleared' where attempt_id=p_attempt and state='abandoned';
  if not found then raise exception 'Only abandoned attempts can be reconciled' using errcode='23514'; end if;
  insert into pos_private.r2_photo_reconciliation(attempt_id,approved_by,note)
    values(p_attempt,current_user,p_note);
end $$;
revoke all on function pos_private.reconcile_r2_photo_absent(uuid,text) from public,anon,authenticated;
revoke all on function pos_private.r2_require_machine() from public,anon,authenticated;
revoke all on function public.reserve_r2_photo(uuid,uuid,uuid,uuid,text,integer),public.begin_r2_photo_attempt(uuid,uuid),public.finalize_r2_photo(uuid,uuid),public.abandon_r2_photo_attempt(uuid,uuid),public.r2_photo_cleanup_status(uuid),public.r2_photo_cleanup_for_request(uuid,uuid,uuid),public.accept_r2_photo_cleanup(uuid) from public,anon;
grant execute on function public.reserve_r2_photo(uuid,uuid,uuid,uuid,text,integer),public.begin_r2_photo_attempt(uuid,uuid),public.finalize_r2_photo(uuid,uuid),public.abandon_r2_photo_attempt(uuid,uuid),public.r2_photo_cleanup_status(uuid),public.r2_photo_cleanup_for_request(uuid,uuid,uuid),public.accept_r2_photo_cleanup(uuid) to authenticated;
commit;
