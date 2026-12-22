export const ACTIVE_ITEM_LINKS_TRIGGERS_SQL = `
  CREATE INDEX IF NOT EXISTS idx_active_item_links_uid
    ON active_item_links(item_uid);
  CREATE INDEX IF NOT EXISTS idx_active_item_links_pr_nocase
    ON active_item_links(kind, ref COLLATE NOCASE) WHERE kind = 'pr';

  CREATE TRIGGER IF NOT EXISTS trg_active_item_links_link_insert
  AFTER INSERT ON item_links
  WHEN EXISTS (
    SELECT 1 FROM items WHERE uid = NEW.item_uid AND status NOT IN ('done', 'canceled')
  ) OR EXISTS (
    SELECT 1 FROM item_events WHERE item_uid = NEW.item_uid AND mail = 'owed'
  )
  BEGIN
    INSERT OR IGNORE INTO active_item_links(kind, ref, item_uid)
    VALUES (NEW.kind, NEW.ref, NEW.item_uid);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_active_item_links_link_delete
  AFTER DELETE ON item_links
  BEGIN
    DELETE FROM active_item_links
     WHERE kind = OLD.kind AND ref = OLD.ref AND item_uid = OLD.item_uid;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_active_item_links_item_reopen
  AFTER UPDATE OF status ON items
  WHEN OLD.status IN ('done', 'canceled') AND NEW.status NOT IN ('done', 'canceled')
  BEGIN
    INSERT OR IGNORE INTO active_item_links(kind, ref, item_uid)
    SELECT kind, ref, item_uid FROM item_links WHERE item_uid = NEW.uid;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_active_item_links_item_close
  AFTER UPDATE OF status ON items
  WHEN OLD.status NOT IN ('done', 'canceled') AND NEW.status IN ('done', 'canceled')
  BEGIN
    DELETE FROM active_item_links
     WHERE item_uid = NEW.uid
       AND NOT EXISTS (SELECT 1 FROM item_events WHERE item_uid = NEW.uid AND mail = 'owed');
  END;

  CREATE TRIGGER IF NOT EXISTS trg_active_item_links_item_delete
  AFTER DELETE ON items
  BEGIN
    DELETE FROM active_item_links WHERE item_uid = OLD.uid;
  END;

  DROP TRIGGER IF EXISTS trg_active_item_links_event_owed;
  CREATE TRIGGER trg_active_item_links_event_owed
  AFTER INSERT ON item_events
  WHEN NEW.mail = 'owed'
    AND EXISTS (SELECT 1 FROM items WHERE uid = NEW.item_uid AND status IN ('done', 'canceled'))
    AND NOT EXISTS (SELECT 1 FROM active_item_links WHERE item_uid = NEW.item_uid LIMIT 1)
  BEGIN
    INSERT OR IGNORE INTO active_item_links(kind, ref, item_uid)
    SELECT kind, ref, item_uid FROM item_links WHERE item_uid = NEW.item_uid;
  END;

  DROP TRIGGER IF EXISTS trg_active_item_links_event_sent;
  CREATE TRIGGER trg_active_item_links_event_sent
  AFTER UPDATE OF mail ON item_events
  WHEN OLD.mail = 'owed'
    AND NEW.mail IS NOT 'owed'
    AND EXISTS (SELECT 1 FROM items WHERE uid = NEW.item_uid AND status IN ('done', 'canceled'))
    AND NOT EXISTS (SELECT 1 FROM item_events WHERE item_uid = NEW.item_uid AND mail = 'owed')
  BEGIN
    DELETE FROM active_item_links WHERE item_uid = NEW.item_uid;
  END;

  DROP TRIGGER IF EXISTS trg_active_item_links_event_delete;
  CREATE TRIGGER trg_active_item_links_event_delete
  AFTER DELETE ON item_events
  WHEN OLD.mail = 'owed'
    AND EXISTS (SELECT 1 FROM items WHERE uid = OLD.item_uid AND status IN ('done', 'canceled'))
    AND NOT EXISTS (SELECT 1 FROM item_events WHERE item_uid = OLD.item_uid AND mail = 'owed')
  BEGIN
    DELETE FROM active_item_links WHERE item_uid = OLD.item_uid;
  END;
`
