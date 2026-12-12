package com.opensquadron.app.feature.squadrons

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.TextButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.QRCodeWriter
import com.opensquadron.app.feature.links.AppLink
import java.io.ByteArrayOutputStream
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import opensquadron.chaincore.model.Address

private const val MAX_BYTES = 12 * 1024 * 1024
private const val MAX_SIDE = 1600
private const val QR_PIXELS = 512

internal fun qrPixels(address: Address): IntArray {
    val matrix = QRCodeWriter().encode(AppLink.Squadron(address).httpsUri(), BarcodeFormat.QR_CODE, QR_PIXELS, QR_PIXELS)
    return IntArray(QR_PIXELS * QR_PIXELS) { index ->
        if (matrix[index % QR_PIXELS, index / QR_PIXELS]) Color.BLACK else Color.WHITE
    }
}

internal fun readQr(
    width: Int,
    height: Int,
    pixels: IntArray,
    parse: (String) -> Address? = ::parseSquadron,
): Address? {
    if (width !in 1..MAX_SIDE || height !in 1..MAX_SIDE || pixels.size != width * height) return null
    val source = RGBLuminanceSource(width, height, pixels)
    for (image in listOf(source, source.invert())) {
        try {
            val text = QRCodeReader().decode(BinaryBitmap(HybridBinarizer(image))).text
            return if (text.length <= 256) parse(text) else null
        } catch (_: ReaderException) {
            continue
        }
    }
    return null
}

private fun imageFrom(resolver: ContentResolver, uri: Uri): Bitmap? {
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) return null
    val bytes = resolver.openInputStream(uri)?.use { input ->
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val count = input.read(buffer)
            if (count <= 0) break
            if (out.size() + count > MAX_BYTES) return null
            out.write(buffer, 0, count)
        }
        out.toByteArray()
    } ?: return null
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    if (options.outWidth !in 1..16384 || options.outHeight !in 1..16384 ||
        options.outWidth.toLong() * options.outHeight > 48_000_000L
    ) return null
    val longest = maxOf(options.outWidth, options.outHeight)
    while (longest > MAX_SIDE * options.inSampleSize.coerceAtLeast(1)) {
        options.inSampleSize = options.inSampleSize.coerceAtLeast(1) * 2
    }
    options.inJustDecodeBounds = false
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
}

@Composable
internal fun SquadronQr(address: Address) {
    val image = remember(address) {
        Bitmap.createBitmap(qrPixels(address), QR_PIXELS, QR_PIXELS, Bitmap.Config.ARGB_8888).asImageBitmap()
    }
    Image(image, "QR code for this squadron", Modifier.fillMaxWidth().testTag("s03-qr"))
}

@Composable
internal fun QrInput(
    enabled: Boolean,
    parse: (String) -> Address? = ::parseSquadron,
    tag: String = "s03-add",
    invalid: String = "Couldn’t read a squadron QR code. Try a closer photo or paste the address.",
    onAddress: (Address) -> Unit,
) {
    val resolver = LocalContext.current.contentResolver
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    fun decode(load: () -> Bitmap?) {
        busy = true
        problem = null
        scope.launch {
            val result = try {
                runInterruptible(Dispatchers.IO) {
                    val bitmap = load() ?: return@runInterruptible null
                    try {
                        val w = bitmap.width
                        val h = bitmap.height
                        if (w !in 1..MAX_SIDE || h !in 1..MAX_SIDE) return@runInterruptible null
                        val pixels = IntArray(w * h)
                        bitmap.getPixels(pixels, 0, w, 0, 0, w, h)
                        readQr(w, h, pixels, parse)
                    } finally {
                        bitmap.recycle()
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            } finally {
                busy = false
            }
            if (result == null) problem = invalid
            else onAddress(result)
        }
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicturePreview()) { photo ->
        if (photo != null) decode { photo }
    }
    val gallery = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) decode { imageFrom(resolver, uri) }
    }
    TextButton(
        onClick = {
            try { camera.launch(null) }
            catch (_: RuntimeException) { problem = "Camera unavailable. Choose an image or paste the address." }
        },
        enabled = enabled && !busy,
        modifier = Modifier.testTag("$tag-scan"),
    ) { Text("Scan QR with camera") }
    TextButton(
        onClick = {
            try { gallery.launch("image/*") }
            catch (_: RuntimeException) { problem = "Image picker unavailable. Paste the address instead." }
        },
        enabled = enabled && !busy,
        modifier = Modifier.testTag("$tag-image"),
    ) { Text("Choose a QR image") }
    if (busy) Note("Reading image…")
    problem?.let { Message(it) }
}
