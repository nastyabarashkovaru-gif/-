UPDATE "BotMessageTemplate"
SET "text" = regexp_replace(
  "text",
  '(ты и сам начн[её]шь расти)\.(</b>)?([[:space:]]*😍)?',
  '\1!\2 😍',
  'gi'
)
WHERE "text" ~* 'ты и сам начн[её]шь расти\.';
