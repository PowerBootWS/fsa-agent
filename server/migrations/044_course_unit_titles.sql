-- Fourth Class course: unit titles are the SOPEEC/ACI Reference Syllabus unit
-- titles (Fourth Class, Nov 2022), so the course reads like the curriculum
-- students and ABSA know. Phase 4 Task 8. Idempotent.
UPDATE course_units AS u SET title = v.title
FROM (VALUES
  ('C4A', 1, 'Elementary Mechanics and Dynamics'),
  ('C4A', 2, 'Elementary Chemistry and Thermodynamics'),
  ('C4A', 3, 'Jurisdictional Legislation, Codes and Standards for Power Engineers'),
  ('C4A', 4, 'Power Plant/Heating Plant Safety'),
  ('C4A', 5, 'Environment'),
  ('C4A', 6, 'Material and Welding'),
  ('C4A', 7, 'Piping and Valves'),
  ('C4A', 8, 'Electricity'),
  ('C4A', 9, 'Energy Plant Instrumentation and Controls'),
  ('C4A', 10, 'Plant Communication'),
  ('C4A', 11, 'Boilers'),
  ('C4A', 12, 'Boiler Systems'),
  ('C4B', 1, 'Lubrication'),
  ('C4B', 2, 'Pumps and Compressors'),
  ('C4B', 3, 'Boiler Safety Devices'),
  ('C4B', 4, 'Plant (Boiler) Operations'),
  ('C4B', 5, 'Power Plant/Heating Plant Maintenance'),
  ('C4B', 6, 'Water Treatment'),
  ('C4B', 7, 'Prime Movers and Engines'),
  ('C4B', 8, 'Auxiliary Building Systems'),
  ('C4B', 9, 'Refrigeration'),
  ('C4B', 10, 'Heating Ventilating and Air Conditioning'),
  ('C4B', 11, 'Heating and Cooling Systems'),
  ('C4B', 12, 'Types of Plants')
) AS v(course_code, unit_num, title)
WHERE u.course_code = v.course_code AND u.unit_num = v.unit_num;
