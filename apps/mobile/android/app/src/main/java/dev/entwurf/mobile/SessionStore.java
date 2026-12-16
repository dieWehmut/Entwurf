package dev.entwurf.mobile;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONException;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Date;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Mutations are serialized by MobileViewModel. The origin, token and original pairing time form one authenticated record. */
final class SessionStore {
    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "dev.entwurf.mobile.session.v1";
    private static final String RECORD = "session";
    private static final int IV_BYTES = 12;
    private final SharedPreferences prefs;

    SessionStore(Context context) {
        prefs = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE);
    }

    private static KeyStore keys() throws GeneralSecurityException, IOException {
        KeyStore keys = KeyStore.getInstance(STORE);
        keys.load(null);
        return keys;
    }

    static byte[] seal(SecretKey key, Gateway gateway)
            throws GeneralSecurityException, IOException, JSONException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        if (iv.length != IV_BYTES) throw new GeneralSecurityException("Invalid IV");
        byte[] encrypted = cipher.doFinal(gateway.encodeSession());
        return ByteBuffer.allocate(iv.length + encrypted.length).put(iv).put(encrypted).array();
    }

    static Gateway open(SecretKey key, byte[] record)
            throws GeneralSecurityException, IOException, JSONException {
        if (record.length <= IV_BYTES + 16) throw new GeneralSecurityException("Invalid session");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, record, 0, IV_BYTES));
        return Gateway.restore(cipher.doFinal(record, IV_BYTES, record.length - IV_BYTES));
    }

    Gateway load() {
        try {
            String value = prefs.getString(RECORD, null);
            if (value == null) return null;
            SecretKey key = (SecretKey) keys().getKey(ALIAS, null);
            if (key != null) return open(key, Base64.decode(value, Base64.NO_WRAP));
        } catch (GeneralSecurityException | IOException | JSONException | RuntimeException invalid) {
            // Expired, corrupted or no longer permitted by this build. Never send its token.
        }
        clear();
        return null;
    }

    void save(Gateway gateway) {
        try {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
            generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setKeyValidityEnd(new Date(System.currentTimeMillis() + gateway.timeLeft()))
                    .build());
            byte[] data = seal(generator.generateKey(), gateway);
            if (prefs.edit().putString(RECORD, Base64.encodeToString(data, Base64.NO_WRAP)).commit()) return;
        } catch (GeneralSecurityException | IOException | JSONException | RuntimeException unavailable) {
            // Continue with the in-memory session only if secure storage is unavailable.
        }
        clear();
    }

    @SuppressLint("ApplySharedPref") // Revocation must be durable before we return.
    void clear() {
        // Complete local revocation before any potentially slow network disconnect.
        prefs.edit().remove(RECORD).commit();
        try {
            keys().deleteEntry(ALIAS);
        } catch (GeneralSecurityException | IOException | RuntimeException unavailable) {
            // The encrypted record is already removed and the next pairing gets a fresh key.
        }
    }
}
