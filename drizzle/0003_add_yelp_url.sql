-- Add dedicated nullable yelp_url column to leads table
-- Existing leads remain unchanged and receive NULL for yelp_url.
ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "yelp_url" text;
