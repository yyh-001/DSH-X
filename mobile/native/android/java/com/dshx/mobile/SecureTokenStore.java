package com.dshx.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 使用 AndroidKeyStore（AES-256-GCM）对每台主机的设备 Bearer Token 加密后存放在私有 SharedPreferences，
 * 避免明文凭证落在应用私有目录中。
 */
final class SecureTokenStore {
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dshx_host_tokens_v1";
    private static final String PREFS_NAME = "dshx_secure_tokens";
    private static final String HOST_KEY_PREFIX = "host_";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String ENVELOPE_PREFIX = "v1:";
    private static final int GCM_TAG_BITS = 128;

    private final SharedPreferences prefs;

    SecureTokenStore(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    synchronized void saveToken(String hostId, String token) throws Exception {
        if (hostId == null || hostId.isEmpty() || token == null || token.isEmpty()) {
            return;
        }
        SecretKey key = getOrCreateKey();
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        byte[] ciphertext = cipher.doFinal(token.getBytes(StandardCharsets.UTF_8));
        String encoded = ENVELOPE_PREFIX
            + Base64.encodeToString(iv, Base64.NO_WRAP)
            + ":"
            + Base64.encodeToString(ciphertext, Base64.NO_WRAP);
        // 同步刷盘，避免配对刚完成用户立即划掉 App 导致异步 apply() 丢 token。
        boolean committed = prefs.edit().putString(prefKey(hostId), encoded).commit();
        if (!committed) {
            throw new IllegalStateException("Failed to persist encrypted host token");
        }
    }

    synchronized String getToken(String hostId) {
        if (hostId == null || hostId.isEmpty()) {
            return "";
        }
        String raw = prefs.getString(prefKey(hostId), null);
        if (raw == null || !raw.startsWith(ENVELOPE_PREFIX)) {
            return "";
        }
        String rest = raw.substring(ENVELOPE_PREFIX.length());
        int sep = rest.indexOf(':');
        if (sep <= 0) {
            return "";
        }
        byte[] iv;
        byte[] ciphertext;
        try {
            iv = Base64.decode(rest.substring(0, sep), Base64.NO_WRAP);
            ciphertext = Base64.decode(rest.substring(sep + 1), Base64.NO_WRAP);
        } catch (Exception ex) {
            return "";
        }
        // 部分设备 AndroidKeyStore 偶发 provider/binder 抖动，解密失败时重试一次避免误判为未配对。
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                SecretKey key = getExistingKey();
                if (key == null) {
                    if (attempt == 0) {
                        continue;
                    }
                    return "";
                }
                Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
                byte[] plain = cipher.doFinal(ciphertext);
                return new String(plain, StandardCharsets.UTF_8);
            } catch (Exception ex) {
                if (attempt == 0) {
                    continue;
                }
                return "";
            }
        }
        return "";
    }

    synchronized void deleteToken(String hostId) {
        if (hostId == null || hostId.isEmpty()) {
            return;
        }
        prefs.edit().remove(prefKey(hostId)).commit();
    }

    /** 仅枚举存在非空加密密文的 hostId 键名，绝不返回任何 Token 值。 */
    synchronized List<String> listHostIds() {
        List<String> hostIds = new ArrayList<>();
        Map<String, ?> all = prefs.getAll();
        if (all == null || all.isEmpty()) {
            return hostIds;
        }
        for (String key : all.keySet()) {
            if (key == null || !key.startsWith(HOST_KEY_PREFIX) || key.length() <= HOST_KEY_PREFIX.length()) {
                continue;
            }
            Object raw = all.get(key);
            if (!(raw instanceof String) || ((String) raw).isEmpty()) {
                continue;
            }
            String hostId = key.substring(HOST_KEY_PREFIX.length());
            if (!hostId.isEmpty()) {
                hostIds.add(hostId);
            }
        }
        return hostIds;
    }

    private static String prefKey(String hostId) {
        return HOST_KEY_PREFIX + hostId;
    }

    private static SecretKey getExistingKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(ANDROID_KEYSTORE);
        keyStore.load(null);
        if (!keyStore.containsAlias(KEY_ALIAS)) {
            return null;
        }
        KeyStore.Entry entry = keyStore.getEntry(KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        return null;
    }

    private static SecretKey getOrCreateKey() throws Exception {
        SecretKey existing = getExistingKey();
        if (existing != null) {
            return existing;
        }
        KeyGenerator keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        keyGenerator.init(spec);
        return keyGenerator.generateKey();
    }
}
