DO $$
DECLARE
  labels_default TEXT;
  label_constraint_count INTEGER;
  draft_reservation_index_count INTEGER;
BEGIN
  SELECT column_default
  INTO labels_default
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'mailbox_items'
    AND column_name = 'labels';

  IF labels_default IS NULL OR labels_default NOT LIKE '%ARRAY[]%' THEN
    RAISE EXCEPTION 'Mailbox labels do not have an empty-array default';
  END IF;

  SELECT count(*)::INTEGER
  INTO label_constraint_count
  FROM pg_constraint
  WHERE conrelid = 'public.mailbox_items'::regclass
    AND conname = 'mailbox_items_labels_bounded';

  IF label_constraint_count <> 1 THEN
    RAISE EXCEPTION 'Mailbox label bound is missing';
  END IF;

  -- An offline draft reserves its client key once, across all drafts.
  SELECT count(*)::INTEGER
  INTO draft_reservation_index_count
  FROM pg_index i
  WHERE i.indrelid = 'public.drafts'::regclass
    AND i.indisunique
    AND i.indpred IS NULL
    AND i.indnatts = 1
    AND i.indkey[0] = (
      SELECT attnum FROM pg_attribute
      WHERE attrelid = 'public.drafts'::regclass AND attname = 'client_idempotency_key'
    );

  IF draft_reservation_index_count <> 1 THEN
    RAISE EXCEPTION 'Offline draft idempotency reservation is missing';
  END IF;
END
$$;

SELECT 'mailbox_state_validation=passed' AS validation_result;
