package com.teyrin.companion.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

private class InMemoryMultiComputerStore : CompanionCredentialStore {
    private val computers = mutableListOf<CompanionCredentials>()
    private var activeId: String? = null
    private var prefs = CompanionPreferences()

    override fun loadCredentials(): CompanionCredentials? =
        computers.firstOrNull { it.deviceId == activeId } ?: computers.firstOrNull()

    override fun saveCredentials(credentials: CompanionCredentials) = savePairedComputer(credentials)

    override fun clearCredentials() {
        computers.clear()
        activeId = null
    }

    override fun loadPairedComputers(): List<CompanionCredentials> = computers.toList()

    override fun savePairedComputer(credentials: CompanionCredentials) {
        computers.removeAll { it.deviceId == credentials.deviceId }
        computers.add(credentials)
        activeId = credentials.deviceId
    }

    override fun setActiveComputer(deviceId: String): CompanionCredentials? {
        val found = computers.firstOrNull { it.deviceId == deviceId } ?: return null
        activeId = found.deviceId
        return found
    }

    override fun removePairedComputer(deviceId: String): CompanionCredentials? {
        computers.removeAll { it.deviceId == deviceId }
        if (activeId == deviceId) activeId = computers.firstOrNull()?.deviceId
        return loadCredentials()
    }

    override fun loadPreferences(): CompanionPreferences = prefs
    override fun savePreferences(preferences: CompanionPreferences) {
        prefs = preferences
    }
}

class MultiComputerVaultTest {
    @Test
    fun `pairing multiple computers preserves existing hosts, switches cleanly, and falls back on removal`() {
        val store = InMemoryMultiComputerStore()
        val mac = CompanionCredentials(
            serverUrl = "https://link.teyrin.app/mac-1",
            accessToken = "tok-mac",
            deviceId = "dev-mac",
            hostName = "Office Mac",
            fingerprint = "fp-mac-1234",
        )
        val pc = CompanionCredentials(
            serverUrl = "https://link.teyrin.app/pc-2",
            accessToken = "tok-pc",
            deviceId = "dev-pc",
            hostName = "Home PC",
            fingerprint = "fp-pc-5678",
        )

        store.savePairedComputer(mac)
        store.savePairedComputer(pc)
        assertEquals(2, store.loadPairedComputers().size)
        assertEquals("dev-pc", store.loadCredentials()?.deviceId)

        val switched = store.setActiveComputer("dev-mac")
        assertEquals("Office Mac", switched?.hostName)
        assertEquals("dev-mac", store.loadCredentials()?.deviceId)

        val afterRemove = store.removePairedComputer("dev-mac")
        assertEquals("Home PC", afterRemove?.hostName)
        assertEquals(1, store.loadPairedComputers().size)

        val afterLastRemove = store.removePairedComputer("dev-pc")
        assertNull(afterLastRemove)
        assertEquals(0, store.loadPairedComputers().size)
    }
}
