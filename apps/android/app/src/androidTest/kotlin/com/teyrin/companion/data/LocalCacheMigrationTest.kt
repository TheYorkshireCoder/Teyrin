package com.teyrin.companion.data

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.UUID
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCacheMigrationTest {
    @Test
    fun v1MigrationPreservesQueueAndEncryptsPayloads() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "cache-migration-${UUID.randomUUID()}"
        val snapshot = CachedSnapshot(hostName = "Migrated desktop")
        val item = OutboxItem(
            id = "queued", prompt = "offline content", createdAt = "2026-12-05T00:00:00Z",
            attachments = listOf(PendingAttachment(
                localId = "attachment", fileName = "sample.pdf", mimeType = "application/pdf",
                sizeBytes = 2_250_000, dataBase64 = "a".repeat(3_000_000),
            )),
        )
        val store = SqliteCacheStore(context, name, name)
        try {
            context.openOrCreateDatabase(name, Context.MODE_PRIVATE, null).use { db ->
                db.execSQL("CREATE TABLE kv_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
                db.execSQL("CREATE TABLE conversations_cache (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, payload TEXT NOT NULL)")
                db.execSQL("CREATE TABLE outbox_queue (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, payload TEXT NOT NULL)")
                db.execSQL("INSERT INTO kv_state VALUES (?, ?)", arrayOf("snapshot_v1", Json.encodeToString(snapshot)))
                db.execSQL("INSERT INTO outbox_queue VALUES (?, ?, ?)", arrayOf(item.id, item.createdAt, Json.encodeToString(item)))
                db.version = 1
            }
            assertEquals(snapshot, store.loadSnapshot())
            assertEquals(listOf(item), store.listOutbox())
            val encrypted = store.readableDatabase.rawQuery(
                "SELECT typeof(payload), substr(payload, 1, 32) FROM outbox_queue", null,
            ).use { cursor ->
                assertEquals(true, cursor.moveToFirst())
                assertEquals("blob", cursor.getString(0))
                cursor.getBlob(1)
            }
            store.clearAll()
            assertEquals(emptyList<OutboxItem>(), store.listOutbox())
            assertEquals(null, store.loadSnapshot())
            assertThrows(IllegalStateException::class.java) {
                CachePayloadCipher(name).decrypt(encrypted, "outbox_queue:queued")
            }
        } finally {
            CachePayloadCipher(name).deleteKey()
            store.close()
            context.deleteDatabase(name)
        }
    }

    @Test
    fun unknownUpgradeLeavesQueuedMessagesIntact() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val store = SqliteCacheStore(context)
        val db = SQLiteDatabase.create(null)
        try {
            store.onCreate(db)
            db.execSQL("INSERT INTO outbox_queue (id, created_at, payload) VALUES ('queued', 'now', 'message')")

            assertThrows(IllegalStateException::class.java) { store.onUpgrade(db, 1, 3) }

            db.rawQuery("SELECT payload FROM outbox_queue WHERE id = 'queued'", null).use { cursor ->
                assertEquals(true, cursor.moveToFirst())
                assertEquals("message", cursor.getString(0))
            }
        } finally {
            db.close()
            store.close()
        }
    }
}
