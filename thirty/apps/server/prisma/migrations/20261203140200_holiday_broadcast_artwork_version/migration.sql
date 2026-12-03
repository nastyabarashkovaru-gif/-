UPDATE "BotMessageTemplate"
SET "imageUrl" = "imageUrl" || '?v=2'
WHERE "imageUrl" LIKE '{public_url}/img/holiday-broadcasts/%.jpg';
