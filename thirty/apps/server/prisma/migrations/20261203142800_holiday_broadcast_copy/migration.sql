UPDATE "BotMessageTemplate"
SET "text" = regexp_replace("text", '(спящие[[:space:] ]+)совы', '\1особы', 'gi')
WHERE "text" ~* 'спящие[[:space:] ]+совы';

UPDATE "BotMessageTemplate"
SET "imageUrl" = '{public_url}/img/holiday-broadcasts/2026-12-27.jpg?v=3'
WHERE "key" = 'holiday_2026-12-27'
  AND "imageUrl" = '{public_url}/img/holiday-broadcasts/2026-12-27.jpg?v=2';
