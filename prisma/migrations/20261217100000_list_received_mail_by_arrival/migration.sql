-- Received mail is listed by when it reached the provider, not when it was
-- fetched: mail fetched late (after an outage, or once a catch-all was set)
-- takes its place by arrival instead of the top of the list. Copies made
-- before this change move to that time too.
UPDATE public.mailbox_items mi
SET created_at = m.provider_timestamp
FROM public.messages m
WHERE m.id = mi.message_id
  AND m.direction = 'INBOUND'
  AND m.provider_timestamp IS NOT NULL
  AND m.provider_timestamp < mi.created_at;
