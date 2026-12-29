package com.medpad.tracker.ui

import android.net.Uri
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.fragment.app.DialogFragment
import com.medpad.tracker.R
import com.medpad.tracker.sync.TrackerContext
import java.io.File
import java.util.UUID

/**
 * Phase 19 (v1.9.16-dev.14, mission item 3) — the CHECK-IN / CHECK-OUT
 * PHOTO picker: camera captures + gallery picks, multi-image, previewed,
 * removable, compressed BEFORE anything is queued or uploaded.
 *
 * Design rules (the mission's exact wording):
 *  * دوربین یا انتخاب از فایل‌ها — TWO entry points: a system camera
 *    capture (ACTION_IMAGE_CAPTURE through a FileProvider URI) and the
 *    system document picker (ACTION_GET_CONTENT, multi-select images);
 *  * پیش‌نمایش چندتصویری — the dialog renders a live thumbnail strip;
 *    every image can be removed before submit;
 *  * EVERY image is copied through a decode → downscale → JPEG-85
 *    recompress into the app's private files dir (max edge 1600px,
 *    ≤ ~10 MB, the server's validation ceiling). The original URIs are
 *    never referenced again — the compressed COPY is what the offline
 *    queue owns, exactly like a voice take;
 *  * limit: 6 per event (the server rejects a 7th — the dialog enforces
 *    the same bound up front with an honest toast).
 *
 * Rotation: the same standing behavior as the voice takes — the dialog
 * is recreated with the no-arg constructor and in-memory state (picked
 * photos) is lost unless already submitted to the queue (the queue owns
 * the files).
 */
class PhotoPicker(
    private val fragment: DialogFragment,
    private val onChanged: () -> Unit,
    private val onError: (String) -> Unit,
) {

    companion object {
        const val MAX_PHOTOS = 6
        private const val MAX_EDGE_PX = 1600
        private const val JPEG_QUALITY = 85
    }

    /** the compressed copies currently attached to the dialog. */
    private val photos = ArrayList<File>()

    /** the FileProvider target of the in-flight camera capture. */
    private var cameraTarget: File? = null

    // ── the system camera (one image per launch) ───────────────────────
    private val takePicture = fragment.registerForActivityResult(
        ActivityResultContracts.TakePicture(),
    ) { ok ->
        val target = cameraTarget
        cameraTarget = null
        if (ok && target != null && target.length() > 0) {
            addCompressed(target, fromCamera = true)
        }
        target?.takeIf { !ok }?.delete()
    }

    // ── the document picker (multi-select of existing images) ─────────
    private val pickImages = fragment.registerForActivityResult(
        ActivityResultContracts.GetMultipleContents(),
    ) { uris: List<Uri> ->
        if (uris.isEmpty()) return@registerForActivityResult
        var added = 0
        for (u in uris) {
            if (photos.size >= MAX_PHOTOS) break
            val f = compress(u) ?: continue
            photos.add(f)
            added++
        }
        if (added == 0 && uris.isNotEmpty()) {
            onError(TrackerContext.app.getString(R.string.photo_invalid))
        } else if (uris.size > added) {
            onError(TrackerContext.app.getString(R.string.photo_limit, MAX_PHOTOS.toString()))
        }
        onChanged()
    }

    fun openCamera() {
        if (photos.size >= MAX_PHOTOS) {
            onError(TrackerContext.app.getString(R.string.photo_limit, MAX_PHOTOS.toString()))
            return
        }
        val dir = File(TrackerContext.app.filesDir, "photos").apply { mkdirs() }
        val target = File(dir, "cam_${UUID.randomUUID()}.jpg")
        val uri = FileProvider.getUriForFile(
            TrackerContext.app,
            TrackerContext.app.packageName + ".photoprovider",
            target,
        )
        cameraTarget = target
        takePicture.launch(uri)
    }

    fun openGallery() {
        if (photos.size >= MAX_PHOTOS) {
            onError(TrackerContext.app.getString(R.string.photo_limit, MAX_PHOTOS.toString()))
            return
        }
        pickImages.launch("image/*")
    }

    fun files(): List<File> = photos.toList()

    fun count(): Int = photos.size

    fun remove(f: File) {
        photos.remove(f)
        f.delete() // not queued yet — the dialog still owns the bytes
        onChanged()
    }

    /** the queue took ownership — stop tracking (no local delete). */
    fun handOver() {
        photos.clear()
    }

    /** decode → downscale → recompress a just-captured camera file. */
    private fun addCompressed(src: File, fromCamera: Boolean) {
        val out = compress(Uri.fromFile(src))
        if (out != null) {
            photos.add(out)
            onChanged()
        } else {
            src.delete()
            onError(TrackerContext.app.getString(R.string.photo_invalid))
        }
        if (fromCamera) src.delete()
    }

    /** ONE shared compress path for camera files and picked URIs. */
    private fun compress(src: Uri): File? {
        return try {
            val resolver = TrackerContext.app.contentResolver
            // 1) read the bounds only
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            resolver.openInputStream(src)?.use { BitmapFactory.decodeStream(it, null, opts) }
            if (opts.outWidth <= 0 || opts.outHeight <= 0) return null
            // 2) decode with the largest power-of-2 downscale that still fits
            var sample = 1
            var w = opts.outWidth
            var h = opts.outHeight
            while (w / 2 >= MAX_EDGE_PX || h / 2 >= MAX_EDGE_PX) {
                sample *= 2
                w /= 2
                h /= 2
            }
            val decode = BitmapFactory.Options().apply { inSampleSize = sample }
            val bmp = resolver.openInputStream(src)?.use {
                BitmapFactory.decodeStream(it, null, decode)
            } ?: return null
            // 3) exact-fit final scale (≤ 1600px on the long edge)
            val scale = minOf(1f, MAX_EDGE_PX.toFloat() / maxOf(bmp.width, bmp.height))
            val scaled = if (scale < 1f) {
                Bitmap.createScaledBitmap(
                    bmp, (bmp.width * scale).toInt().coerceAtLeast(1), (bmp.height * scale).toInt().coerceAtLeast(1), true,
                )
            } else bmp
            // 4) write the JPEG copy into filesDir/photos
            val dir = File(TrackerContext.app.filesDir, "photos").apply { mkdirs() }
            val out = File(dir, "ph_${UUID.randomUUID()}.jpg")
            out.outputStream().use { fos ->
                scaled.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, fos)
            }
            if (scaled !== bmp) scaled.recycle()
            if (bmp !== scaled) bmp.recycle()
            if (out.length() <= 0) {
                out.delete()
                null
            } else out
        } catch (_: Exception) {
            null
        }
    }
}
