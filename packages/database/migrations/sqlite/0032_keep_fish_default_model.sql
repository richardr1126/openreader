-- New Fish Audio setups default to S3 Pro Free. Setups that relied on the old
-- default keep it, so their cloned and saved voices stay reachable.
UPDATE `admin_providers` SET `default_model` = 's2.1-pro-free'
WHERE `provider_type` = 'fish-audio' AND trim(coalesce(`default_model`, '')) = '';
