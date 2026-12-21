package nl.giejay.android.tv.immich.api.service

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST

@Serializable
data class TvPairingRequest(val name: String)

@Serializable
data class TvPairing(val code: String, val token: String)

@Serializable
enum class TvPairingStatus {
    @SerialName("waiting")
    WAITING,

    @SerialName("connected")
    CONNECTED,

    @SerialName("expired")
    EXPIRED,
}

@Serializable
data class TvPairingStatusResponse(val status: TvPairingStatus)

interface ImmichAuthenticationService {
    @POST("tv/pairing")
    suspend fun startPairing(@Body request: TvPairingRequest): Response<TvPairing>

    @GET("tv/pairing")
    suspend fun getPairingStatus(@Header("x-immich-tv-token") token: String): Response<TvPairingStatusResponse>
}
