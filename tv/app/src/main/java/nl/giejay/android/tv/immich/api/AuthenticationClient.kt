package nl.giejay.android.tv.immich.api

import nl.giejay.android.tv.immich.api.serializer.ApiJson
import nl.giejay.android.tv.immich.api.service.ImmichAuthenticationService
import nl.giejay.android.tv.immich.api.service.TvPairing
import nl.giejay.android.tv.immich.api.service.TvPairingRequest
import nl.giejay.android.tv.immich.api.service.TvPairingStatus
import okhttp3.MediaType.Companion.toMediaType
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import timber.log.Timber
import java.io.IOException

class AuthenticationClient(serverUrl: String) {
    private val authService = Retrofit.Builder()
        .addConverterFactory(ApiJson.asConverterFactory("application/json".toMediaType()))
        .baseUrl("$serverUrl/api/")
        .build()
        .create(ImmichAuthenticationService::class.java)

    suspend fun startPairing(tvName: String): TvPairing? =
        try {
            authService.startPairing(TvPairingRequest(tvName)).body()
        } catch (e: IOException) {
            Timber.w(e, "Could not start pairing")
            null
        }

    suspend fun getPairingStatus(token: String): TvPairingStatus? =
        try {
            authService.getPairingStatus(token).body()?.status
        } catch (e: IOException) {
            Timber.w(e, "Could not get the pairing status")
            null
        }
}
