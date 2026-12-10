import pg from 'pg';

export function createPool(connectionString = process.env.DATABASE_URL) {
  return new pg.Pool({ connectionString });
}

export async function migrate(pool: pg.Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS records (
      id         integer PRIMARY KEY,
      post_id    integer NOT NULL,
      name       text    NOT NULL,
      email      text    NOT NULL,
      body       text    NOT NULL,
      version    integer NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS uploads (
      id         serial PRIMARY KEY,
      filename   text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    -- An incoming row that differs from the stored record. Never applied until a user decides.
    CREATE TABLE IF NOT EXISTS conflicts (
      id          serial PRIMARY KEY,
      upload_id   integer NOT NULL REFERENCES uploads(id),
      record_id   integer NOT NULL REFERENCES records(id),
      incoming    jsonb   NOT NULL,
      status      text    NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'kept', 'replaced', 'superseded')),
      resolved_at timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS conflicts_pending ON conflicts (record_id) WHERE status = 'pending';
  `);
}
