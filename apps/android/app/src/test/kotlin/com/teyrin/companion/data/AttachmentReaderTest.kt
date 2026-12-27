package com.teyrin.companion.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AttachmentReaderTest {
    @Test
    fun `bounded attachment reads accept exact limit and reject longer streams`() {
        val exact = byteArrayOf(1, 2, 3, 4)
        assertArrayEquals(exact, readAttachmentBounded(exact.inputStream(), 4))
        val oversized = byteArrayOf(1, 2, 3, 4, 5).inputStream()
        assertThrows(IllegalArgumentException::class.java) {
            readAttachmentBounded(oversized, 4)
        }
        assertEquals(0, oversized.available())
    }

    @Test
    fun `bounded attachment reads stop after the first excess byte`() {
        val input = ByteArray(100_000).inputStream()
        assertThrows(IllegalArgumentException::class.java) {
            readAttachmentBounded(input, 10)
        }
        assertEquals(100_000 - 11, input.available())
    }

    @Test
    fun `sanitizeAttachmentFileName normalises extensionless picker IDs, heic photos, and traversal paths`() {
        assertEquals(
            "1000012345.jpg",
            sanitizeAttachmentFileName("1000012345", fallbackBase = "photo", forceExtension = ".jpg"),
        )
        assertEquals(
            "PXL_20261128_001.jpg",
            sanitizeAttachmentFileName("PXL_20261128_001.HEIC", fallbackBase = "photo", forceExtension = ".jpg"),
        )
        assertEquals(
            "shot.jpg",
            sanitizeAttachmentFileName("../../DCIM/Camera/shot.png", fallbackBase = "photo", forceExtension = ".jpg"),
        )
        assertEquals(
            "photo.jpg",
            sanitizeAttachmentFileName("   ", fallbackBase = "photo", forceExtension = ".jpg"),
        )
        val longName = "a".repeat(250) + ".png"
        val truncated = sanitizeAttachmentFileName(longName, fallbackBase = "photo", forceExtension = ".jpg")
        assertTrue(truncated.length <= 200)
        assertTrue(truncated.endsWith(".jpg"))
    }

    @Test
    fun `isImageUpload detects images by MIME, extension, and file header signatures`() {
        val jpegMagic = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        val pngMagic = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)
        val heicMagic = byteArrayOf(0x00, 0x00, 0x00, 0x18, 'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte(), 'h'.code.toByte(), 'e'.code.toByte(), 'i'.code.toByte(), 'c'.code.toByte())
        val pdfMagic = "%PDF-1.7".encodeToByteArray()

        assertTrue(isImageUpload("application/octet-stream", "1000012345", jpegMagic))
        assertTrue(isImageUpload("application/octet-stream", "blob", pngMagic))
        assertTrue(isImageUpload("application/octet-stream", "photo", heicMagic))
        assertTrue(isImageUpload("image/heic", "shot", byteArrayOf(1, 2)))
        assertFalse(isImageUpload("application/pdf", "report.pdf", pdfMagic))
        assertFalse(isImageUpload("text/plain", "notes.txt", "hello".encodeToByteArray()))
    }

    @Test
    fun `inferNonImageExtension resolves standard document MIME types`() {
        assertEquals(".pdf", inferNonImageExtension("application/pdf"))
        assertEquals(".docx", inferNonImageExtension("application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
        assertEquals(".txt", inferNonImageExtension("text/plain"))
        assertNull(inferNonImageExtension("application/octet-stream"))
    }
}
