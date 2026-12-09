import type { Migration } from "./types.js";

export const MIGRATION_017_STAGE6_4_WORKORDER_LINKS: Migration = {
  version: 17,
  name: "stage6-4-workorder-links",
  sql: `
    CREATE TABLE IF NOT EXISTS work_order_work_items (
      order_id TEXT NOT NULL REFERENCES agent_work_orders(order_id) ON DELETE CASCADE,
      work_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      link_role TEXT NOT NULL DEFAULT 'PRIMARY' CHECK (
        link_role IN ('PRIMARY', 'SUBTASK', 'VERIFICATION')
      ),
      linked_by TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      PRIMARY KEY (order_id, work_id),
      UNIQUE (work_id)
    );

    CREATE INDEX IF NOT EXISTS idx_work_order_work_items_order
      ON work_order_work_items(order_id, linked_at ASC);

    CREATE INDEX IF NOT EXISTS idx_work_order_work_items_work
      ON work_order_work_items(work_id);
  `,
};
