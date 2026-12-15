-- Seed bin master data (Plant -> Warehouse -> Zone -> Bin).
-- Bins start empty; stock only enters through POST /inventory/receive.

INSERT INTO bins (bin_code, plant, warehouse, zone) VALUES
  ('A-12', 'PLANT-01', 'WH-01', 'ZONE-A'),
  ('A-13', 'PLANT-01', 'WH-01', 'ZONE-A'),
  ('A-14', 'PLANT-01', 'WH-01', 'ZONE-A'),
  ('B-05', 'PLANT-01', 'WH-01', 'ZONE-B'),
  ('B-06', 'PLANT-01', 'WH-01', 'ZONE-B'),
  ('B-07', 'PLANT-01', 'WH-01', 'ZONE-B'),
  ('C-01', 'PLANT-01', 'WH-01', 'ZONE-C'),
  ('C-02', 'PLANT-01', 'WH-01', 'ZONE-C')
ON CONFLICT (bin_code) DO NOTHING;
