package com.teyrin.companion.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
internal const val MAX_INCOGNITO_ATTACHMENT_BYTES = 8 * 1024 * 1024
// Allow room for compressible photos while bounding the provider's input stream.
private const val MAX_SOURCE_BYTES = 32 * 1024 * 1024
private const val TARGET_VISION_BYTES = 2_000_000
private const val MAX_IMAGE_DIMENSION = 1568
private const val MAX_ANIMATED_GIF_BYTES = 4 * 1024 * 1024

private val KNOWN_IMAGE_EXTENSIONS = setOf(
    ".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".avif", ".bmp", ".gif",
)

internal fun readAttachmentBounded(input: InputStream, maxBytes: Int): ByteArray {
    require(maxBytes > 0)
    val output = ByteArrayOutputStream(minOf(maxBytes, 8192))
    val buffer = ByteArray(8192)
    var total = 0
    while (true) {
        // Read one byte beyond the limit to distinguish an exact fit from an oversized stream.
        val read = input.read(buffer, 0, minOf(buffer.size, maxBytes - total + 1))
        if (read == -1) break
        check(read > 0) { "Selected file stream did not make progress." }
        require(read <= maxBytes - total) { "Selected file is larger than the 32 MB source limit." }
        output.write(buffer, 0, read)
        total += read
    }
    return output.toByteArray()
}

/**
 * Normalises a raw display name into a plain basename acceptable to Desktop's
 * attachment validator (no slashes, non-empty, <= 200 chars, optional forced extension).
 */
fun sanitizeAttachmentFileName(
    rawName: String,
    fallbackBase: String = "attachment",
    forceExtension: String? = null,
): String {
    val leaf = rawName
        .replace('\\', '/')
        .substringAfterLast('/')
        .replace(Regex("[\\p{Cntrl}]"), "_")
        .trim()
        .trimStart('.')
    val safeLeaf = if (leaf.isBlank() || leaf == "." || leaf == "..") fallbackBase else leaf

    val ext = forceExtension
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?.let { if (it.startsWith(".")) it.lowercase() else ".${it.lowercase()}" }

    if (ext == null) {
        return safeLeaf.take(200)
    }

    val stripped = safeLeaf.replace(Regex("\\.[A-Za-z0-9]{1,10}$"), "").trim().ifBlank { fallbackBase }
    val maxStem = (200 - ext.length).coerceAtLeast(1)
    return stripped.take(maxStem) + ext
}

/**
 * Infers a file extension for common non-image documents when Android's DocumentProvider omits one.
 */
fun inferNonImageExtension(rawMime: String): String? = when (rawMime.trim().lowercase()) {
    "application/pdf" -> ".pdf"
    "text/plain" -> ".txt"
    "text/csv", "text/comma-separated-values" -> ".csv"
    "text/markdown" -> ".md"
    "application/json" -> ".json"
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document" -> ".docx"
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" -> ".xlsx"
    "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> ".pptx"
    else -> null
}

/**
 * Returns true if the MIME type, filename extension, or leading file signature represents an image.
 */
fun isImageUpload(
    rawMime: String,
    displayName: String,
    bytes: ByteArray,
): Boolean {
    val mime = rawMime.trim().lowercase()
    if (mime.startsWith("image/")) return true

    val lowerName = displayName.trim().lowercase()
    if (KNOWN_IMAGE_EXTENSIONS.any { lowerName.endsWith(it) }) return true

    if (bytes.size >= 4) {
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        val b2 = bytes[2].toInt() and 0xFF
        val b3 = bytes[3].toInt() and 0xFF
        // JPEG: FF D8 FF
        if (b0 == 0xFF && b1 == 0xD8 && b2 == 0xFF) return true
        // PNG: 89 50 4E 47
        if (b0 == 0x89 && b1 == 0x50 && b2 == 0x4E && b3 == 0x47) return true
        // GIF: GIF8
        if (b0 == 0x47 && b1 == 0x49 && b2 == 0x46 && b3 == 0x38) return true
    }
    if (bytes.size >= 12) {
        // WebP: RIFF....WEBP
        if (bytes[0] == 'R'.code.toByte() &&
            bytes[1] == 'I'.code.toByte() &&
            bytes[2] == 'F'.code.toByte() &&
            bytes[3] == 'F'.code.toByte() &&
            bytes[8] == 'W'.code.toByte() &&
            bytes[9] == 'E'.code.toByte() &&
            bytes[10] == 'B'.code.toByte() &&
            bytes[11] == 'P'.code.toByte()
        ) {
            return true
        }
        // HEIC/HEIF/AVIF ISO BMFF container: ....ftyp
        if (bytes[4] == 'f'.code.toByte() &&
            bytes[5] == 't'.code.toByte() &&
            bytes[6] == 'y'.code.toByte() &&
            bytes[7] == 'p'.code.toByte()
        ) {
            return true
        }
    }
    return false
}

/**
 * Reads an attachment URI into memory on an I/O dispatcher, normalising photos (including
 * HEIC/PNG/WebP and extensionless Photo Picker items) into EXIF-oriented JPEGs for Desktop upload.
 */
suspend fun readAttachmentFromUri(
    context: Context,
    uri: Uri,
    compressIfImage: Boolean = true,
    maxAttachmentBytes: Int = MAX_ATTACHMENT_BYTES,
): Result<PendingAttachment> = withContext(Dispatchers.IO) {
    runCatching {
        val resolver = context.contentResolver
        val rawMime = runCatching { resolver.getType(uri) }.getOrNull() ?: "application/octet-stream"
        val displayName = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull() ?: uri.lastPathSegment?.substringAfterLast('/') ?: "attachment"

        val rawBytes = resolver.openInputStream(uri)?.use { readAttachmentBounded(it, MAX_SOURCE_BYTES) }
            ?: error("Could not read selected file.")
        require(rawBytes.isNotEmpty()) { "Selected file is empty." }

        val finalBytes: ByteArray
        val finalMime: String
        val finalName: String

        val treatAsImage = compressIfImage && isImageUpload(rawMime, displayName, rawBytes)
        val keepAnimatedGif = rawMime.equals("image/gif", ignoreCase = true) && rawBytes.size <= MAX_ANIMATED_GIF_BYTES

        if (treatAsImage && !keepAnimatedGif) {
            val decoded = decodeScaledSoftwareBitmap(rawBytes)
                ?: error("Could not decode the selected photo.")
            try {
                finalBytes = encodeJpegUnderBudget(decoded)
            } finally {
                decoded.recycle()
            }
            finalMime = "image/jpeg"
            finalName = sanitizeAttachmentFileName(
                rawName = displayName,
                fallbackBase = "photo",
                forceExtension = ".jpg",
            )
        } else if (treatAsImage && keepAnimatedGif) {
            finalBytes = rawBytes
            finalMime = "image/gif"
            finalName = sanitizeAttachmentFileName(
                rawName = displayName,
                fallbackBase = "image",
                forceExtension = ".gif",
            )
        } else {
            finalBytes = rawBytes
            finalMime = rawMime
            val hasExtension = Regex("\\.[A-Za-z0-9]{1,10}$").containsMatchIn(displayName.trim())
            finalName = sanitizeAttachmentFileName(
                rawName = displayName,
                fallbackBase = "attachment",
                forceExtension = if (hasExtension) null else inferNonImageExtension(rawMime),
            )
        }

        require(finalBytes.isNotEmpty()) { "Processed file is empty." }
        require(finalBytes.size <= maxAttachmentBytes) {
            val mb = maxAttachmentBytes / (1024 * 1024)
            "File is larger than the $mb MB upload limit."
        }
        val persistableUri = uri.toString().takeIf {
            uri.scheme == "content" && !uri.authority.orEmpty().endsWith(".fileprovider")
        }
        PendingAttachment(
            localId = "att_${UUID.randomUUID()}",
            fileName = finalName,
            mimeType = finalMime,
            sizeBytes = finalBytes.size.toLong(),
            dataBase64 = Base64.encodeToString(finalBytes, Base64.NO_WRAP),
            sourceUri = persistableUri,
        )
    }
}

private fun decodeScaledSoftwareBitmap(
    rawBytes: ByteArray,
): Bitmap? {
    val listener = ImageDecoder.OnHeaderDecodedListener { decoder, info, _ ->
        val w = info.size.width
        val h = info.size.height
        val longest = maxOf(w, h)
        if (longest > MAX_IMAGE_DIMENSION) {
            val scale = MAX_IMAGE_DIMENSION.toFloat() / longest.toFloat()
            val targetW = (w * scale).toInt().coerceAtLeast(1)
            val targetH = (h * scale).toInt().coerceAtLeast(1)
            decoder.setTargetSize(targetW, targetH)
        }
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
    }

    return runCatching {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(rawBytes)), listener)
    }.getOrNull() ?: decodeWithBitmapFactory(rawBytes)
}

private fun decodeWithBitmapFactory(rawBytes: ByteArray): Bitmap? = runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
    val w = bounds.outWidth
    val h = bounds.outHeight
    if (w <= 0 || h <= 0) return@runCatching null
    var sample = 1
    while (maxOf(w / sample, h / sample) > MAX_IMAGE_DIMENSION * 2) {
        sample *= 2
    }
    val opts = BitmapFactory.Options().apply {
        inSampleSize = sample
        inPreferredConfig = Bitmap.Config.ARGB_8888
    }
    val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, opts) ?: return@runCatching null
    val longest = maxOf(decoded.width, decoded.height)
    if (longest <= MAX_IMAGE_DIMENSION) {
        decoded
    } else {
        val scale = MAX_IMAGE_DIMENSION.toFloat() / longest.toFloat()
        val targetW = (decoded.width * scale).toInt().coerceAtLeast(1)
        val targetH = (decoded.height * scale).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(decoded, targetW, targetH, true)
        if (scaled !== decoded) decoded.recycle()
        scaled
    }
}.getOrNull()

private fun encodeJpegUnderBudget(bitmap: Bitmap): ByteArray {
    var best = ByteArray(0)
    for (quality in intArrayOf(82, 72, 60)) {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)
        best = out.toByteArray()
        if (best.size <= TARGET_VISION_BYTES) {
            return best
        }
    }
    return best
}
