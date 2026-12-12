import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'product.dart';

/// Minimal key/value secret store. The production implementation is
/// [SecureVault]; tests use [MemoryVault].
abstract class Vault {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

/// Platform secure storage (Android Keystore-backed prefs, iOS/macOS
/// Keychain, Linux libsecret, Windows DPAPI, Web WebCrypto+IndexedDB), with
/// every option namespaced per product. Each product ships as its own app with
/// its own application id / bundle id / origin, so the OS already separates
/// the stores; the namespace is a second, explicit line.
class SecureVault implements Vault {
  SecureVault(WaslaProduct product)
    : _storage = FlutterSecureStorage(
        aOptions: AndroidOptions(
          preferencesKeyPrefix: product.storageNamespace,
          storageNamespace: product.storageNamespace,
        ),
        iOptions: IOSOptions(
          accountName: product.storageNamespace,
          accessibility: KeychainAccessibility.first_unlock_this_device,
        ),
        // The data-protection keychain needs a keychain-access-group
        // entitlement, which only a build signed with an Apple Team ID can
        // carry (errSecMissingEntitlement -34018 otherwise). Until the owner
        // provides signing, macOS uses the login keychain, still per user and
        // per product account name.
        mOptions: MacOsOptions(
          accountName: product.storageNamespace,
          usesDataProtectionKeychain: false,
        ),
        webOptions: WebOptions(
          dbName: product.storageNamespace,
          publicKey: product.storageNamespace,
        ),
      );

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String value) =>
      _storage.write(key: key, value: value);

  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

class MemoryVault implements Vault {
  final Map<String, String> values = {};

  @override
  Future<String?> read(String key) async => values[key];

  @override
  Future<void> write(String key, String value) async => values[key] = value;

  @override
  Future<void> delete(String key) async => values.remove(key);
}
