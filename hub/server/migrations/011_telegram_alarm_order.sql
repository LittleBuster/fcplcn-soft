DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'hub_telegram_alarm_deliveries'::regclass
       AND attname = 'queue_position' AND NOT attisdropped
  ) THEN
    ALTER TABLE hub_telegram_alarm_deliveries ADD COLUMN queue_position bigint;
    CREATE SEQUENCE hub_telegram_alarm_queue_position AS bigint
      OWNED BY hub_telegram_alarm_deliveries.queue_position;

    -- Older rows have no insertion sequence. Preserve their observation order,
    -- with outages ahead of recoveries at the same timestamp.
    WITH legacy AS (
      SELECT delivery.event_id, delivery.chat_id, row_number() OVER (
        ORDER BY alarm.observed_at DESC, (alarm.alarm_key LIKE 'recovered/%') DESC,
                 delivery.event_id DESC, delivery.chat_id DESC
      ) AS reverse_position
      FROM hub_telegram_alarm_deliveries delivery
      JOIN hub_telegram_alarms alarm ON alarm.id = delivery.event_id
    )
    UPDATE hub_telegram_alarm_deliveries AS delivery
       SET queue_position = -legacy.reverse_position
      FROM legacy WHERE (delivery.event_id, delivery.chat_id) = (legacy.event_id, legacy.chat_id);

    ALTER TABLE hub_telegram_alarm_deliveries
      ALTER COLUMN queue_position SET DEFAULT nextval('hub_telegram_alarm_queue_position'),
      ALTER COLUMN queue_position SET NOT NULL;
  END IF;
END;
$migration$;

CREATE INDEX IF NOT EXISTS hub_telegram_alarm_deliveries_recipient
  ON hub_telegram_alarm_deliveries (token_hash, chat_id, queue_position) WHERE state = 'pending';
