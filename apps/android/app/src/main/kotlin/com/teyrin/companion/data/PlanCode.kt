package com.teyrin.companion.data

/**
 * One code sets up another of the owner's devices: the plan's single-use code,
 * then the key that opens their synced chats. Teyrin's servers only ever see the
 * first half. Either half is accepted alone, as older versions gave.
 */
data class PlanCode(val activationCode: String?, val recoveryKey: String?) {
    val text: String get() = listOfNotNull(activationCode, recoveryKey).joinToString("-")

    companion object {
        private val RECOVERY_KEY = Regex("TEYRIN-SYNC-(?:[0-9A-F]{8}-){8}[0-9A-F]{4}")

        fun read(raw: String): PlanCode {
            // A long code picks up line breaks when it is sent in a message.
            val text = raw.uppercase().replace(Regex("\\s+"), "")
            val recoveryKey = RECOVERY_KEY.find(text)?.value
            require(recoveryKey != null || "TEYRIN-SYNC-" !in text) {
                "Part of that code is missing. Copy it again and paste all of it."
            }
            val rest = recoveryKey?.let { text.replace(it, "") } ?: text
            return PlanCode(rest.trim('-', '.').ifEmpty { null }, recoveryKey)
        }
    }
}
