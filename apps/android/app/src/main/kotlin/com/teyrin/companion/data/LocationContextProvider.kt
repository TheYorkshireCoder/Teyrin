package com.teyrin.companion.data

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.os.Build
import androidx.core.content.ContextCompat
import java.util.Locale
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Privacy-first "When In Use" approximate location context provider for Android.
 *
 * - Strictly opt-in (off by default in Settings).
 * - Never requests background location.
 * - Never attaches location to Local-only or Incognito chats.
 * - Rounds coordinates to ~1 km (2 decimal places) and resolves city/region
 *   locally so everyday prompts ("weather right now", "nearby hardware store")
 *   work naturally without exposing an exact street address.
 */
data class ApproximateLocationContext(
    val placeLabel: String?,
    val roundedLat: Double,
    val roundedLon: Double,
) {
    fun displaySummary(): String {
        val coords = String.format(Locale.UK, "%.2f, %.2f", roundedLat, roundedLon)
        return if (!placeLabel.isNullOrBlank()) {
            "$placeLabel ($coords)"
        } else {
            coords
        }
    }

    fun toPromptContextLine(): String {
        val coords = String.format(Locale.UK, "%.2f, %.2f", roundedLat, roundedLon)
        return if (!placeLabel.isNullOrBlank()) {
            "User's approximate current location: $placeLabel (approx. $coords)."
        } else {
            "User's approximate current location: coordinates $coords."
        }
    }
}

interface LocationContextSource {
    fun hasPermission(): Boolean
    suspend fun readApproximateLocation(): ApproximateLocationContext?
}

class AndroidLocationContextProvider(
    private val context: Context,
    private val nowMs: () -> Long = System::currentTimeMillis,
) : LocationContextSource {

    override fun hasPermission(): Boolean {
        val coarse = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
        val fine = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_FINE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
        return coarse || fine
    }

    @SuppressLint("MissingPermission")
    override suspend fun readApproximateLocation(): ApproximateLocationContext? =
        withContext(Dispatchers.IO) {
            if (!hasPermission()) return@withContext null
            val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
                ?: return@withContext null
            val providers = listOfNotNull(
                LocationManager.NETWORK_PROVIDER,
                LocationManager.GPS_PROVIDER,
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) LocationManager.FUSED_PROVIDER else null,
            )
            val now = nowMs()
            var best: Location? = null
            for (provider in providers) {
                val loc = runCatching { manager.getLastKnownLocation(provider) }.getOrNull() ?: continue
                if (!isLocationFresh(loc.time, now)) continue
                if (best == null || loc.time > best.time) {
                    best = loc
                }
            }
            val chosen = best ?: return@withContext null
            val roundedLat = roundToApproxKm(chosen.latitude)
            val roundedLon = roundToApproxKm(chosen.longitude)
            val label = runCatching { reverseGeocodePlace(roundedLat, roundedLon) }.getOrNull()
            ApproximateLocationContext(
                placeLabel = label,
                roundedLat = roundedLat,
                roundedLon = roundedLon,
            )
        }

    @Suppress("DEPRECATION")
    private fun reverseGeocodePlace(lat: Double, lon: Double): String? {
        if (!Geocoder.isPresent()) return null
        val geocoder = Geocoder(context, Locale.getDefault())
        val addresses = geocoder.getFromLocation(lat, lon, 1) ?: return null
        val addr = addresses.firstOrNull() ?: return null
        val parts = listOfNotNull(
            addr.locality?.takeIf { it.isNotBlank() } ?: addr.subAdminArea?.takeIf { it.isNotBlank() },
            addr.adminArea?.takeIf { it.isNotBlank() && it != addr.locality },
            addr.countryName?.takeIf { it.isNotBlank() },
        )
        return parts.distinct().joinToString(", ").takeIf { it.isNotBlank() }
    }

    companion object {
        const val MAX_LOCATION_AGE_MS: Long = 30L * 60L * 1000L
        private const val MAX_FUTURE_SKEW_MS: Long = 5L * 60L * 1000L

        fun isLocationFresh(
            locationTimeMs: Long,
            nowMs: Long,
            maxAgeMs: Long = MAX_LOCATION_AGE_MS,
        ): Boolean {
            if (locationTimeMs <= 0L) return false
            val ageMs = nowMs - locationTimeMs
            return ageMs in -MAX_FUTURE_SKEW_MS..maxAgeMs
        }

        fun roundToApproxKm(degrees: Double): Double =
            (degrees * 100.0).roundToInt() / 100.0
    }
}
