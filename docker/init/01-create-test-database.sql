-- Integration tests run against their own database on the same instance, so a test
-- run can truncate freely without touching the seeded development data.
CREATE DATABASE pas_test OWNER pas;
