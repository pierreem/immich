package nl.giejay.android.tv.immich.api

import com.google.common.truth.Truth.assertThat
import kotlinx.coroutines.test.runTest
import nl.giejay.android.tv.immich.api.service.TvPairing
import nl.giejay.android.tv.immich.api.service.TvPairingStatus
import nl.giejay.android.tv.immich.auth.pairingUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Before
import org.junit.Test

class AuthenticationClientTest {
    private val server = MockWebServer()
    private lateinit var client: AuthenticationClient

    @Before
    fun setUp() {
        server.start()
        client = AuthenticationClient(server.url("/").toString().trimEnd('/'))
    }

    @After
    fun tearDown() = server.shutdown()

    @Test
    fun startsPairingWithTheNameOfTheTv() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(201)
                .setBody("""{"code":"ABC234","token":"secret","expiresAt":"2026-12-21T10:15:00.000Z"}"""),
        )

        assertThat(client.startPairing("Salon")).isEqualTo(TvPairing("ABC234", "secret"))
        val request = server.takeRequest()
        assertThat(request.method).isEqualTo("POST")
        assertThat(request.path).isEqualTo("/api/tv/pairing")
        assertThat(request.body.readUtf8()).isEqualTo("""{"name":"Salon"}""")
    }

    @Test
    fun readsThePairingStatusWithTheToken() = runTest {
        server.enqueue(MockResponse().setBody("""{"status":"connected"}"""))

        assertThat(client.getPairingStatus("secret")).isEqualTo(TvPairingStatus.CONNECTED)
        assertThat(server.takeRequest().getHeader("x-immich-tv-token")).isEqualTo("secret")
    }

    @Test
    fun keepsWaitingWhenTheServerFails() = runTest {
        server.enqueue(MockResponse().setResponseCode(502))

        assertThat(client.getPairingStatus("secret")).isNull()
    }

    @Test
    fun opensTheTvSettingsWithTheCode() {
        assertThat(pairingUrl("https://photos.example.com", "ABC234"))
            .isEqualTo("https://photos.example.com/user-settings?isOpen=tv&tvCode=ABC234")
    }
}
