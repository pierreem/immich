package nl.giejay.android.tv.immich.auth

import android.os.Build
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.core.net.toUri
import androidx.core.view.isVisible
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.navigation.NavOptions
import androidx.navigation.fragment.findNavController
import com.gathin.photodream.TvConnection
import com.github.alexzhirkevich.customqrgenerator.QrData
import com.github.alexzhirkevich.customqrgenerator.vector.QrCodeDrawable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import nl.giejay.android.tv.immich.R
import nl.giejay.android.tv.immich.api.AuthenticationClient
import nl.giejay.android.tv.immich.api.service.TvPairing
import nl.giejay.android.tv.immich.api.service.TvPairingStatus
import nl.giejay.android.tv.immich.databinding.FragmentAuthByPhoneBinding
import nl.giejay.android.tv.immich.shared.prefs.API_KEY
import nl.giejay.android.tv.immich.shared.prefs.HOST_NAME
import nl.giejay.android.tv.immich.shared.prefs.PreferenceManager
import nl.giejay.android.tv.immich.shared.prefs.SCREENSAVER_ALBUMS
import nl.giejay.android.tv.immich.shared.prefs.SCREENSAVER_PEOPLE
import kotlin.time.Duration.Companion.seconds

private val POLL_INTERVAL = 3.seconds
private val RETRY_INTERVAL = 15.seconds

fun pairingUrl(serverUrl: String, code: String) = "$serverUrl/user-settings?isOpen=tv&tvCode=$code"

class AuthByPhoneFragment : Fragment() {

    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?,
    ): View {
        val binding = FragmentAuthByPhoneBinding.inflate(inflater, container, false)
        binding.root.keepScreenOn = true
        val serverUrl = getString(R.string.pairing_server)
        viewLifecycleOwner.lifecycleScope.launch {
            viewLifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                signIn(serverUrl, connect(binding, serverUrl))
            }
        }
        return binding.root
    }

    private suspend fun connect(binding: FragmentAuthByPhoneBinding, serverUrl: String): TvPairing {
        val client = AuthenticationClient(serverUrl)
        while (true) {
            val pairing = client.startPairing(Build.MODEL)
            if (pairing == null) {
                binding.qrText.text = getString(R.string.pairing_offline, serverUrl.toUri().host)
                delay(RETRY_INTERVAL)
                continue
            }
            showCode(binding, serverUrl, pairing.code)
            if (waitUntilConnected(client, pairing.token)) return pairing
        }
    }

    private suspend fun waitUntilConnected(client: AuthenticationClient, token: String): Boolean {
        while (true) {
            delay(POLL_INTERVAL)
            when (client.getPairingStatus(token)) {
                TvPairingStatus.CONNECTED -> return true
                TvPairingStatus.EXPIRED -> return false
                TvPairingStatus.WAITING, null -> Unit
            }
        }
    }

    private fun showCode(binding: FragmentAuthByPhoneBinding, serverUrl: String, code: String) {
        binding.qr.setImageDrawable(QrCodeDrawable(QrData.Url(pairingUrl(serverUrl, code))))
        binding.qr.isVisible = true
        binding.qrProgressBar.isVisible = false
        binding.qrText.text = getString(R.string.pairing_enter_code, code, serverUrl.toUri().host)
    }

    private fun signIn(serverUrl: String, pairing: TvPairing) {
        PreferenceManager.save(SCREENSAVER_ALBUMS, emptySet())
        PreferenceManager.save(SCREENSAVER_PEOPLE, emptySet())
        PreferenceManager.save(API_KEY, pairing.token)
        PreferenceManager.save(HOST_NAME, serverUrl)
        TvConnection.connect(requireContext(), serverUrl, pairing.token)
        findNavController().navigate(
            AuthByPhoneFragmentDirections.actionGlobalHomeFragment(),
            NavOptions.Builder().setPopUpTo(R.id.authFragment, true).build(),
        )
    }
}
