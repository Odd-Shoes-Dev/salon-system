ALTER TABLE salons
  ADD COLUMN loyalty_redemption_points INTEGER,
  ADD COLUMN loyalty_redemption_value_ugx INTEGER,
  ADD CONSTRAINT salons_loyalty_redemption_points_positive
    CHECK (loyalty_redemption_points IS NULL OR loyalty_redemption_points > 0),
  ADD CONSTRAINT salons_loyalty_redemption_value_positive
    CHECK (loyalty_redemption_value_ugx IS NULL OR loyalty_redemption_value_ugx > 0);

ALTER TABLE visits
  ADD COLUMN points_discount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT visits_points_discount_nonnegative CHECK (points_discount >= 0);
