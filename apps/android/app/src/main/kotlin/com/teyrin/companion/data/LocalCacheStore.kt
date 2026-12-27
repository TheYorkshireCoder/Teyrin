package com.teyrin.companion.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

interface CompanionCacheStore {
    fun saveSnapshot(snapshot: CachedSnapshot)
    fun loadSnapshot(): CachedSnapshot?
    fun saveSnapshotForComputer(computerId: String, snapshot: CachedSnapshot) =
        saveSnapshot(snapshot.copy(computerId = computerId))
    fun loadSnapshotForComputer(computerId: String): CachedSnapshot? =
        loadSnapshot()?.takeIf { it.computerId == null || it.computerId == computerId }
    fun saveConversation(detail: ConversationDetailDto)
    fun loadConversation(conversationId: String): ConversationDetailDto?
    fun deleteConversation(conversationId: String) {}
    fun saveConversationForComputer(computerId: String, detail: ConversationDetailDto) =
        saveConversation(detail)
    fun loadConversationForComputer(computerId: String, conversationId: String): ConversationDetailDto? =
        loadConversation(conversationId)
    fun deleteConversationForComputer(computerId: String, conversationId: String) =
        deleteConversation(conversationId)
    fun saveLastSeq(seq: Long)
    fun loadLastSeq(): Long
    fun saveLastSeqForComputer(computerId: String, seq: Long) = saveLastSeq(seq)
    fun loadLastSeqForComputer(computerId: String): Long = loadLastSeq()
    fun enqueueOutbox(item: OutboxItem)
    fun listOutbox(): List<OutboxItem>
    fun listOutboxForComputer(computerId: String): List<OutboxItem> =
        listOutbox().filter { it.computerId == computerId }
    fun removeOutbox(id: String)
    fun updateOutboxError(id: String, error: String?)
    fun clearComputerData(computerId: String) {
        listOutbox().filter { it.computerId == computerId }.forEach { removeOutbox(it.id) }
    }
    fun clearAll()
}

class SqliteCacheStore internal constructor(context: Context, databaseName: String, keyAlias: String) :
    SQLiteOpenHelper(context, databaseName, null, DB_VERSION),
    CompanionCacheStore {

    constructor(context: Context) : this(context, DB_NAME, KEY_ALIAS)

    private val cipher = CachePayloadCipher(keyAlias)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE kv_state (
                k TEXT PRIMARY KEY,
                v BLOB NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE conversations_cache (
                id TEXT PRIMARY KEY,
                updated_at TEXT NOT NULL,
                payload BLOB NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE outbox_queue (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                payload BLOB NOT NULL
            )
            """.trimIndent(),
        )
    }

    override fun onConfigure(db: SQLiteDatabase) {
        db.rawQuery("PRAGMA secure_delete = ON", null).use { cursor ->
            check(cursor.moveToFirst() && cursor.getInt(0) == 1)
        }
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion == 1 && newVersion == 2) {
            migratePayloads(db, "kv_state", "k", "v", listOf(KEY_SNAPSHOT))
            migratePayloads(db, "conversations_cache", "id", "payload", listIds(db, "conversations_cache"))
            migratePayloads(db, "outbox_queue", "id", "payload", listIds(db, "outbox_queue"))
            return
        }
        // Never discard queued messages when a migration has not been written.
        // SQLiteOpenHelper rolls back its upgrade transaction on this exception.
        throw IllegalStateException("No companion cache migration from $oldVersion to $newVersion")
    }

    @Synchronized
    override fun saveSnapshot(snapshot: CachedSnapshot) {
        writePayload(writableDatabase, "kv_state", "k", "v", KEY_SNAPSHOT, json.encodeToString(snapshot))
    }

    @Synchronized
    override fun loadSnapshot(): CachedSnapshot? {
        val raw = loadPayload("kv_state", "k", "v", KEY_SNAPSHOT) ?: return null
        return runCatching { json.decodeFromString<CachedSnapshot>(raw) }.getOrNull()
    }

    @Synchronized
    override fun saveSnapshotForComputer(computerId: String, snapshot: CachedSnapshot) {
        val scopedKey = "$KEY_SNAPSHOT:$computerId"
        writePayload(
            writableDatabase,
            "kv_state",
            "k",
            "v",
            scopedKey,
            json.encodeToString(snapshot.copy(computerId = computerId)),
        )
    }

    @Synchronized
    override fun loadSnapshotForComputer(computerId: String): CachedSnapshot? {
        val scopedRaw = loadPayload("kv_state", "k", "v", "$KEY_SNAPSHOT:$computerId")
        if (scopedRaw != null) {
            return runCatching { json.decodeFromString<CachedSnapshot>(scopedRaw) }.getOrNull()
        }
        // Cloud standalone identities are strictly isolated per identity and never fall back
        // to the legacy single-computer default snapshot.
        if (computerId.startsWith("cloud_acct_")) return null
        return loadSnapshot()?.takeIf { it.computerId == null || it.computerId == computerId }
    }

    @Synchronized
    override fun saveConversation(detail: ConversationDetailDto) {
        val values = ContentValues().apply {
            put("id", detail.id)
            put("updated_at", detail.updatedAt)
            put("payload", cipher.encrypt(json.encodeToString(detail), "conversations_cache:${detail.id}"))
        }
        check(writableDatabase.insertWithOnConflict(
            "conversations_cache",
            null,
            values,
            SQLiteDatabase.CONFLICT_REPLACE,
        ) != -1L)
    }

    @Synchronized
    override fun loadConversation(conversationId: String): ConversationDetailDto? {
        val raw = loadPayload("conversations_cache", "id", "payload", conversationId) ?: return null
        return runCatching { json.decodeFromString<ConversationDetailDto>(raw) }.getOrNull()
    }

    @Synchronized
    override fun deleteConversation(conversationId: String) {
        writableDatabase.delete("conversations_cache", "id = ?", arrayOf(conversationId))
    }

    @Synchronized
    override fun saveConversationForComputer(computerId: String, detail: ConversationDetailDto) {
        val scopedId = "$computerId:${detail.id}"
        val values = ContentValues().apply {
            put("id", scopedId)
            put("updated_at", detail.updatedAt)
            put("payload", cipher.encrypt(json.encodeToString(detail), "conversations_cache:$scopedId"))
        }
        check(
            writableDatabase.insertWithOnConflict(
                "conversations_cache",
                null,
                values,
                SQLiteDatabase.CONFLICT_REPLACE,
            ) != -1L,
        )
    }

    @Synchronized
    override fun loadConversationForComputer(computerId: String, conversationId: String): ConversationDetailDto? {
        val scopedRaw = loadPayload("conversations_cache", "id", "payload", "$computerId:$conversationId")
        if (scopedRaw != null) {
            return runCatching { json.decodeFromString<ConversationDetailDto>(scopedRaw) }.getOrNull()
        }
        if (computerId.startsWith("cloud_acct_")) return null
        return loadConversation(conversationId)
    }

    @Synchronized
    override fun deleteConversationForComputer(computerId: String, conversationId: String) {
        writableDatabase.delete("conversations_cache", "id = ?", arrayOf("$computerId:$conversationId"))
    }

    @Synchronized
    override fun saveLastSeq(seq: Long) {
        putKv(KEY_LAST_SEQ, seq.toString())
    }

    @Synchronized
    override fun loadLastSeq(): Long = getKv(KEY_LAST_SEQ)?.toLongOrNull() ?: 0L

    @Synchronized
    override fun saveLastSeqForComputer(computerId: String, seq: Long) {
        putKv("$KEY_LAST_SEQ:$computerId", seq.toString())
    }

    @Synchronized
    override fun loadLastSeqForComputer(computerId: String): Long =
        getKv("$KEY_LAST_SEQ:$computerId")?.toLongOrNull() ?: 0L

    @Synchronized
    override fun clearComputerData(computerId: String) {
        val db = writableDatabase
        val toRemove = listOutbox().filter { it.computerId == computerId }.map { it.id }
        db.beginTransaction()
        try {
            db.delete("kv_state", "k = ? OR k = ?", arrayOf("$KEY_SNAPSHOT:$computerId", "$KEY_LAST_SEQ:$computerId"))
            db.delete("conversations_cache", "id LIKE ?", arrayOf("$computerId:%"))
            for (id in toRemove) {
                db.delete("outbox_queue", "id = ?", arrayOf(id))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    override fun enqueueOutbox(item: OutboxItem) {
        val values = ContentValues().apply {
            put("id", item.id)
            put("created_at", item.createdAt)
            put("payload", cipher.encrypt(json.encodeToString(item), "outbox_queue:${item.id}"))
        }
        check(writableDatabase.insertWithOnConflict(
            "outbox_queue",
            null,
            values,
            SQLiteDatabase.CONFLICT_REPLACE,
        ) != -1L)
    }

    @Synchronized
    override fun listOutbox(): List<OutboxItem> {
        return listIds(readableDatabase, "outbox_queue", "created_at ASC, id ASC").map { id ->
            val raw = checkNotNull(loadPayload("outbox_queue", "id", "payload", id))
            json.decodeFromString<OutboxItem>(raw)
        }
    }

    @Synchronized
    override fun removeOutbox(id: String) {
        writableDatabase.delete("outbox_queue", "id = ?", arrayOf(id))
    }

    @Synchronized
    override fun updateOutboxError(id: String, error: String?) {
        val existing = listOutbox().find { it.id == id } ?: return
        enqueueOutbox(existing.copy(error = error))
    }

    @Synchronized
    override fun clearAll() {
        try {
            val db = writableDatabase
            db.beginTransaction()
            try {
                db.delete("kv_state", null, null)
                db.delete("conversations_cache", null, null)
                db.delete("outbox_queue", null, null)
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        } finally {
            cipher.deleteKey()
        }
    }

    private fun listIds(db: SQLiteDatabase, table: String, order: String? = null): List<String> =
        db.query(table, arrayOf("id"), null, null, null, null, order).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
        }

    private fun migratePayloads(db: SQLiteDatabase, table: String, key: String, column: String, ids: List<String>) {
        for (id in ids) {
            val plaintext = readPayload(db, table, key, column, id)?.toString(Charsets.UTF_8) ?: continue
            writePayload(db, table, key, column, id, plaintext, replace = false)
        }
    }

    private fun loadPayload(table: String, key: String, column: String, id: String): String? =
        readPayload(readableDatabase, table, key, column, id)?.let { cipher.decrypt(it, "$table:$id") }

    private fun readPayload(db: SQLiteDatabase, table: String, key: String, column: String, id: String): ByteArray? {
        // An offline attachment can exceed Android's CursorWindow capacity.
        val result = java.io.ByteArrayOutputStream()
        var offset = 1
        while (true) {
            val chunk = db.rawQuery(
                "SELECT substr(CAST($column AS BLOB), ?, $READ_CHUNK_BYTES) FROM $table WHERE $key = ?",
                arrayOf(offset.toString(), id),
            ).use { cursor -> if (cursor.moveToFirst()) cursor.getBlob(0) ?: ByteArray(0) else return null }
            result.write(chunk)
            if (chunk.size < READ_CHUNK_BYTES) return result.toByteArray()
            offset += chunk.size
        }
    }

    private fun writePayload(
        db: SQLiteDatabase, table: String, key: String, column: String, id: String,
        value: String, replace: Boolean = true,
    ) {
        val values = ContentValues().apply { put(column, cipher.encrypt(value, "$table:$id")) }
        if (replace) {
            values.put(key, id)
            check(db.insertWithOnConflict(table, null, values, SQLiteDatabase.CONFLICT_REPLACE) != -1L)
        } else {
            check(db.update(table, values, "$key = ?", arrayOf(id)) == 1)
        }
    }

    private fun putKv(key: String, value: String) {
        val values = ContentValues().apply {
            put("k", key)
            put("v", value)
        }
        writableDatabase.insertWithOnConflict(
            "kv_state",
            null,
            values,
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    private fun getKv(key: String): String? {
        readableDatabase.query(
            "kv_state",
            arrayOf("v"),
            "k = ?",
            arrayOf(key),
            null,
            null,
            null,
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }

    companion object {
        private const val DB_NAME = "teyrin_companion_cache.db"
        private const val DB_VERSION = 2
        private const val KEY_ALIAS = "teyrin_companion_cache_key_v1"
        private const val READ_CHUNK_BYTES = 256 * 1024
        private const val KEY_SNAPSHOT = "snapshot_v1"
        private const val KEY_LAST_SEQ = "last_seq_v1"
    }
}
