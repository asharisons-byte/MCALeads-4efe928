-- Migration 0019: merge exact duplicate sms_messages rows created by
-- one send displayed/stored twice (curly vs straight apostrophe).
-- Keeps DELIVERED over SENT, lead-linked over unlinked, then earliest.
-- Only rows matching org + phone last10 + direction + normalized
-- text within 120 seconds are removed. Idempotent. APPLY 0019.
DO $mca$
BEGIN
  DELETE FROM sms_messages d
  USING sms_messages k
  WHERE k.id <> d.id
    AND k.organization_id IS NOT DISTINCT FROM d.organization_id
    AND lower(coalesce(k.direction,'outbound')) = lower(coalesce(d.direction,'outbound'))
    AND right(regexp_replace(coalesce(k.phone,''),'[^0-9]','','g'),10)
      = right(regexp_replace(coalesce(d.phone,''),'[^0-9]','','g'),10)
    AND length(regexp_replace(coalesce(d.phone,''),'[^0-9]','','g')) >= 10
    AND translate(regexp_replace(trim(coalesce(k.message,'')),'\s+',' ','g'),
          chr(8216)||chr(8217)||chr(8220)||chr(8221)||chr(8211)||chr(8212), '''''""--')
      = translate(regexp_replace(trim(coalesce(d.message,'')),'\s+',' ','g'),
          chr(8216)||chr(8217)||chr(8220)||chr(8221)||chr(8211)||chr(8212), '''''""--')
    AND trim(coalesce(d.message,'')) <> ''
    AND abs(extract(epoch FROM (coalesce(k.sent_at,k.created_at)
          - coalesce(d.sent_at,d.created_at)))) <= 120
    AND (
      (upper(coalesce(k.status,''))='DELIVERED' AND upper(coalesce(d.status,''))<>'DELIVERED')
      OR (upper(coalesce(k.status,''))=upper(coalesce(d.status,''))
          AND k.lead_id IS NOT NULL AND d.lead_id IS NULL)
      OR (upper(coalesce(k.status,''))=upper(coalesce(d.status,''))
          AND (k.lead_id IS NOT NULL) = (d.lead_id IS NOT NULL)
          AND k.id < d.id)
    );
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0019 duplicate merge skipped: %', SQLERRM;
END
$mca$;
