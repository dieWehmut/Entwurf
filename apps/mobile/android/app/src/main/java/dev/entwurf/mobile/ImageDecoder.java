package dev.entwurf.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * Decodes verified PNG/JPEG/WebP bytes into a phone preview whose long edge is at
 * most 2048px. Headers are inspected before any native decode so hostile files
 * cannot claim huge dimensions. Worker thread only.
 */
final class ImageDecoder {
    private static final int MAX_EDGE = 2048;
    private static final int MAX_SOURCE_EDGE = 16384;
    private static final long MAX_PIXELS = 64L * 1024 * 1024;

    private ImageDecoder() {}

    static Bitmap decode(byte[] data) throws IOException {
        dimensions(data); // Format allowlist and cheap dimension sanity before native decoding.
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new IOException("Undecodable image");
        String mime = bounds.outMimeType;
        if (mime != null && !mime.equals("image/png") && !mime.equals("image/jpeg")
                && !mime.equals("image/webp")) {
            throw new IOException("Unsupported image format");
        }
        checkSize(bounds.outWidth, bounds.outHeight);
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        // Power-of-two subsampling, smallest sample whose long edge fits the preview cap.
        int sample = 1;
        int longest = Math.max(bounds.outWidth, bounds.outHeight);
        while ((longest + sample - 1) / sample > MAX_EDGE) sample <<= 1;
        options.inSampleSize = sample;
        Bitmap bitmap = BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (bitmap == null) throw new IOException("Undecodable image");
        int edge = Math.max(bitmap.getWidth(), bitmap.getHeight());
        if (edge > MAX_EDGE) { // Guard against decoders that ignore inSampleSize.
            int width = Math.max(1, (int) ((long) bitmap.getWidth() * MAX_EDGE / edge));
            int height = Math.max(1, (int) ((long) bitmap.getHeight() * MAX_EDGE / edge));
            Bitmap scaled = Bitmap.createScaledBitmap(bitmap, width, height, true);
            if (scaled != bitmap) bitmap.recycle();
            bitmap = scaled;
        }
        return bitmap;
    }

    private static void checkSize(long width, long height) throws IOException {
        if (width < 1 || height < 1 || width > MAX_SOURCE_EDGE || height > MAX_SOURCE_EDGE
                || width * height > MAX_PIXELS) {
            throw new IOException("Invalid image dimensions");
        }
    }

    private static void dimensions(byte[] data) throws IOException {
        if (data.length >= 24 && (data[0] & 0xff) == 0x89 && data[1] == 0x50
                && data[2] == 0x4e && data[3] == 0x47 && data[4] == 0x0d && data[5] == 0x0a
                && data[6] == 0x1a && data[7] == 0x0a
                && data[12] == 'I' && data[13] == 'H' && data[14] == 'D' && data[15] == 'R') {
            long width = u32be(data, 16);
            long height = u32be(data, 20);
            checkSize(width, height);
            return;
        }
        if (data.length >= 4 && (data[0] & 0xff) == 0xff && (data[1] & 0xff) == 0xd8) {
            jpegSize(data);
            return;
        }
        if (data.length >= 16 && data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F'
                && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P') {
            webpSize(data);
            return;
        }
        throw new IOException("Unsupported image format");
    }

    private static void jpegSize(byte[] data) throws IOException {
        int i = 2;
        while (i < data.length) {
            if ((data[i] & 0xff) != 0xff) {
                i++;
                continue;
            }
            while (i < data.length && (data[i] & 0xff) == 0xff) i++;
            if (i >= data.length) break;
            int marker = data[i++] & 0xff;
            if (marker == 0x00 || marker == 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
            if (marker == 0xda) break; // Compressed scan reached without a frame header.
            if (i + 2 > data.length) break;
            int length = u16be(data, i);
            if (length < 2 || i + length > data.length) throw new IOException("Truncated image");
            boolean frame = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
                    || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
            if (frame) {
                if (length < 8) throw new IOException("Truncated image");
                checkSize(u16be(data, i + 5), u16be(data, i + 3));
                return;
            }
            i += length;
        }
        throw new IOException("Unsupported image format");
    }

    private static void webpSize(byte[] data) throws IOException {
        int pos = 12;
        while (pos + 8 <= data.length) {
            String type = new String(data, pos, 4, StandardCharsets.US_ASCII);
            long size = u32le(data, pos + 4);
            int payload = pos + 8;
            if (size > data.length - payload) throw new IOException("Truncated image");
            if (type.equals("VP8X") && size >= 10) {
                checkSize(1 + u24le(data, payload + 4), 1 + u24le(data, payload + 7));
                return;
            }
            if (type.equals("VP8 ") && size >= 10) {
                if ((data[payload + 3] & 0xff) != 0x9d || (data[payload + 4] & 0xff) != 0x01
                        || (data[payload + 5] & 0xff) != 0x2a) {
                    throw new IOException("Invalid image");
                }
                checkSize(u16le(data, payload + 6) & 0x3fff, u16le(data, payload + 8) & 0x3fff);
                return;
            }
            if (type.equals("VP8L") && size >= 5) {
                if ((data[payload] & 0xff) != 0x2f) throw new IOException("Invalid image");
                int bits = (int) u32le(data, payload + 1);
                checkSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
                return;
            }
            pos = payload + (int) size + ((int) size & 1);
        }
        throw new IOException("Unsupported image format");
    }

    private static int u16be(byte[] data, int i) {
        return ((data[i] & 0xff) << 8) | (data[i + 1] & 0xff);
    }

    private static long u32be(byte[] data, int i) {
        return ((data[i] & 0xffL) << 24) | ((data[i + 1] & 0xffL) << 16)
                | ((data[i + 2] & 0xffL) << 8) | (data[i + 3] & 0xffL);
    }

    private static int u16le(byte[] data, int i) {
        return (data[i] & 0xff) | ((data[i + 1] & 0xff) << 8);
    }

    private static int u24le(byte[] data, int i) {
        return (data[i] & 0xff) | ((data[i + 1] & 0xff) << 8) | ((data[i + 2] & 0xff) << 16);
    }

    private static long u32le(byte[] data, int i) {
        return (data[i] & 0xffL) | ((data[i + 1] & 0xffL) << 8)
                | ((data[i + 2] & 0xffL) << 16) | ((data[i + 3] & 0xffL) << 24);
    }
}
