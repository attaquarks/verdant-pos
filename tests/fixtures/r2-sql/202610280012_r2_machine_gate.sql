-- LOCAL ONLY. Do not apply hosted without independent review and approval.
-- Remove the old untrusted entry point; retain it only as a fail-closed compatibility stub.
begin;
revoke select on public.r2_product_photos from authenticated;
grant select (shop_id,product_id,version) on public.r2_product_photos to authenticated;
create or replace function public.begin_r2_photo_attempt(p_request_id uuid,p_attempt_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform pos_private.r2_require_machine();
  raise exception 'Bound request required' using errcode='42501';
end $$;
create function public.begin_r2_photo_attempt(p_request_id uuid,p_attempt_id uuid,
  p_actor_id uuid,p_shop_id uuid,p_product_id uuid,p_expected_version uuid,p_digest text,p_byte_size integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r pos_private.r2_photo_requests%rowtype; v_current uuid; v_actor uuid; v_key text;
begin
  perform pos_private.r2_require_machine();
  if p_attempt_id is null or p_actor_id is null or p_shop_id is null or p_product_id is null then
    raise exception 'Request unavailable' using errcode='42501'; end if;
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id;
  if not found or r.shop_id is distinct from p_shop_id or r.product_id is distinct from p_product_id
    or r.actor_id is distinct from p_actor_id or r.expected_version is distinct from p_expected_version
    or r.digest is distinct from p_digest or r.byte_size is distinct from p_byte_size then
    raise exception 'Request unavailable' using errcode='42501'; end if;
  v_actor := p_actor_id;
  perform 1 from public.shop_memberships where shop_id=p_shop_id and user_id=p_actor_id and is_active for share;
  if not found then raise exception 'Active shop membership required' using errcode='42501'; end if;
  perform id from public.shops where id=r.shop_id for share;
  -- A post-wait fresh snapshot is required for serialized capacity checks.
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Photo capacity requires READ COMMITTED' using errcode='25001'; end if;
  -- Global capacity lock before shop quota lock everywhere both are needed.
  perform pg_catalog.pg_advisory_xact_lock(62531013::bigint);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(r.shop_id::text, 62531011));
  perform id from public.products where shop_id=r.shop_id and id=r.product_id for update;
  if not found then raise exception 'Product unavailable' using errcode='42501'; end if;
  select * into r from pos_private.r2_photo_requests where request_id=p_request_id for update;
  if not found or r.shop_id is distinct from p_shop_id or r.product_id is distinct from p_product_id
    or r.actor_id is distinct from v_actor or r.expected_version is distinct from p_expected_version
    or r.digest is distinct from p_digest or r.byte_size is distinct from p_byte_size or r.state<>'pending' or r.created_at<=clock_timestamp()-interval '24 hours' then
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

-- Requires a server-authenticated actor and user-JWT metadata selection first.
-- Exact logical version makes physical resolution a single paired snapshot.
create function public.r2_photo_current_for_actor(p_actor_id uuid,p_shop_id uuid,p_product_id uuid,p_version uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a pos_private.r2_photo_attempts%rowtype;
begin
  perform pos_private.r2_require_machine();
  perform 1 from public.shop_memberships where shop_id=p_shop_id and user_id=p_actor_id and is_active for share;
  if not found then raise exception 'Active shop membership required' using errcode='42501'; end if;
  select t.* into a from public.r2_product_photos p
    join pos_private.r2_photo_attempts t on t.attempt_id=p.attempt_id and t.request_id=p.version and t.state='committed'
    join public.products product on product.shop_id=p.shop_id and product.id=p.product_id
    where p.shop_id=p_shop_id and p.product_id=p_product_id and p.version=p_version;
  if not found then return null; end if;
  return jsonb_build_object('shop',p_shop_id,'product',p_product_id,'version',p_version,'attempt',a.attempt_id,'key',a.object_key);
end $$;
revoke all on function public.r2_photo_current_for_actor(uuid,uuid,uuid,uuid) from public,anon;
grant execute on function public.r2_photo_current_for_actor(uuid,uuid,uuid,uuid) to authenticated;

revoke all on function public.begin_r2_photo_attempt(uuid,uuid,uuid,uuid,uuid,uuid,text,integer) from public,anon;
grant execute on function public.begin_r2_photo_attempt(uuid,uuid,uuid,uuid,uuid,uuid,text,integer) to authenticated;
commit;
