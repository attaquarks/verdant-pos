-- LOCAL CANDIDATE ONLY. Do not apply to any hosted database without approval.
-- A receipt belongs to its authenticated creating actor (including active staff),
-- not to everyone with access to the shop. Return logical IDs only.
begin;
create index r2_cleanup_pending_actor on pos_private.r2_photo_cleanup(shop_id,actor_id,successor_request) where state='pending';
create function public.r2_photo_pending_cleanup(p_shop_id uuid,p_product_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_actor uuid; v_requests jsonb;
begin
  v_actor := pos_private.lock_member(p_shop_id);
  if not exists (select 1 from public.products where shop_id=p_shop_id and id=p_product_id) then
    raise exception 'Product unavailable' using errcode='42501';
  end if;
  select coalesce(jsonb_agg(r.request_id order by c.created_at,r.request_id),'[]'::jsonb) into v_requests
    from pos_private.r2_photo_cleanup c
    join pos_private.r2_photo_requests r on r.request_id=c.successor_request
    where c.shop_id=p_shop_id and c.actor_id=v_actor and c.state='pending'
      and r.shop_id=p_shop_id and r.actor_id=v_actor and r.product_id=p_product_id
      and r.state='committed';
  return v_requests;
end $$;
revoke all on function public.r2_photo_pending_cleanup(uuid,uuid) from public,anon;
grant execute on function public.r2_photo_pending_cleanup(uuid,uuid) to authenticated;
commit;
