import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../database.mjs'
import { decryptString, encryptString } from '../secure.mjs'
import { ACCOUNT_CARD_PERIOD_MS, accountCardError, accountCardTotp } from '../../admin/account-card-format.mjs'

export const ACCOUNT_CARD_PAGE_SIZE = 50

function localKey(keyFile, dbFile) {
  try {
    const key = fs.readFileSync(keyFile, 'utf8')
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('invalid_account_cards_key')
    return key
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (fs.existsSync(dbFile)) throw new Error('missing_account_cards_key')
    const key = randomBytes(32).toString('hex')
    try {
      fs.writeFileSync(keyFile, key, { mode: 0o600, flag: 'wx' })
      return key
    } catch (cause) {
      if (cause.code !== 'EEXIST') throw cause
      return localKey(keyFile, dbFile)
    }
  }
}

/** Separate SQLite file. No references to the gateway's users, VMs or account scheduler. */
export class AccountCardsRepo {
  #db
  #key

  constructor(dataDir) {
    const directory = path.join(dataDir, 'account-cards')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const file = path.join(directory, 'cards.sqlite')
    this.#key = localKey(path.join(directory, 'cards.key'), file)
    const db = new DatabaseSync(file)
    try {
      fs.chmodSync(file, 0o600)
      db.exec('PRAGMA busy_timeout = 200; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
      db.exec(
        [
          'CREATE TABLE IF NOT EXISTS cards (',
          '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
          '  account TEXT NOT NULL COLLATE NOCASE UNIQUE,',
          '  password TEXT NOT NULL,',
          '  seed TEXT NOT NULL,',
          '  plan TEXT NOT NULL,',
          "  quality TEXT NOT NULL DEFAULT 'unknown' CHECK (quality IN ('unknown', 'normal', 'degraded'))",
          ');',
          'CREATE TABLE IF NOT EXISTS mailboxes (',
          '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
          '  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,',
          '  email TEXT NOT NULL COLLATE NOCASE,',
          '  url TEXT NOT NULL,',
          '  UNIQUE (card_id, email)',
          ');',
        ].join('\n'),
      )
    } catch (error) {
      db.close()
      throw error
    }
    this.#db = db
  }

  list(offset, query) {
    const db = this.#db
    const filter = 'WHERE instr(lower(account), lower(?)) > 0'
    const total = db.prepare('SELECT COUNT(*) AS total FROM cards ' + filter).get(query).total
    const page = Math.min(offset, total ? Math.floor((total - 1) / ACCOUNT_CARD_PAGE_SIZE) * ACCOUNT_CARD_PAGE_SIZE : 0)
    const rows = db
      .prepare('SELECT id, account, seed, plan, quality FROM cards ' + filter + ' ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(query, ACCOUNT_CARD_PAGE_SIZE, page)
    const plans = db
      .prepare('SELECT DISTINCT plan FROM cards ORDER BY plan COLLATE NOCASE')
      .all()
      .map((row) => row.plan)
    const mailboxes = new Map(rows.map((row) => [row.id, []]))
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(',')
      const emails = db
        .prepare('SELECT id, card_id, email FROM mailboxes WHERE card_id IN (' + placeholders + ') ORDER BY id')
        .all(...mailboxes.keys())
      for (const { id, card_id, email } of emails) mailboxes.get(card_id).push({ id, email })
    }
    const now = Date.now()
    return {
      total,
      offset: page,
      page_size: ACCOUNT_CARD_PAGE_SIZE,
      plans,
      server_time: now,
      totp_expires_at: (Math.floor(now / ACCOUNT_CARD_PERIOD_MS) + 1) * ACCOUNT_CARD_PERIOD_MS,
      items: rows.map(({ seed, ...row }) => ({
        ...row,
        code: accountCardTotp(decryptString(seed, this.#key), now),
        mailboxes: mailboxes.get(row.id),
      })),
    }
  }

  importCards(cards, plan) {
    const insert = this.#db.prepare(
      'INSERT INTO cards (account, password, seed, plan) VALUES (?, ?, ?, ?) ON CONFLICT(account) DO NOTHING',
    )
    return withTransaction(this.#db, () => {
      let imported = 0
      for (const { account, password, seed } of cards) {
        imported += insert.run(
          account,
          encryptString(password, this.#key),
          encryptString(seed, this.#key),
          plan,
        ).changes
      }
      return { imported, duplicates: cards.length - imported }
    })
  }

  update(ids, { plan, quality }) {
    const update = this.#db.prepare(
      'UPDATE cards SET plan = COALESCE(?, plan), quality = COALESCE(?, quality) WHERE id = ?',
    )
    return withTransaction(this.#db, () => {
      let updated = 0
      for (const id of ids) updated += update.run(plan ?? null, quality ?? null, id).changes
      return updated
    })
  }

  delete(ids) {
    const remove = this.#db.prepare('DELETE FROM cards WHERE id = ?')
    return withTransaction(this.#db, () => {
      let deleted = 0
      for (const id of ids) deleted += remove.run(id).changes
      return deleted
    })
  }

  deleteDegraded() {
    return this.#db.prepare("DELETE FROM cards WHERE quality = 'degraded'").run().changes
  }

  replaceTotp(id, seed) {
    const changed = this.#db
      .prepare('UPDATE cards SET seed = ? WHERE id = ?')
      .run(encryptString(seed, this.#key), id).changes
    if (!changed) throw accountCardError('卡密已删除或不存在', 404)
  }

  password(id) {
    const row = this.#db.prepare('SELECT password FROM cards WHERE id = ?').get(id)
    if (!row) throw accountCardError('卡密已删除或不存在', 404)
    return decryptString(row.password, this.#key)
  }

  saveMailbox(id, { email, url }) {
    const row = this.#db
      .prepare(
        [
          'INSERT INTO mailboxes (card_id, email, url)',
          'SELECT id, ?, ? FROM cards WHERE id = ?',
          'ON CONFLICT(card_id, email) DO UPDATE SET url = excluded.url',
          'RETURNING id;',
        ].join('\n'),
      )
      .get(email, encryptString(url, this.#key), id)
    if (!row) throw accountCardError('卡密已删除或不存在', 404)
    return row
  }

  mailboxUrl(id, mailboxId) {
    const row = this.#db.prepare('SELECT url FROM mailboxes WHERE card_id = ? AND id = ?').get(id, mailboxId)
    if (!row) throw accountCardError('邮箱已删除或不存在', 404)
    return decryptString(row.url, this.#key)
  }
}
