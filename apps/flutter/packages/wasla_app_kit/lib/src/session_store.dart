import 'errors.dart';
import 'product.dart';
import 'session.dart';
import 'vault.dart';

/// The only place an app reads or writes its session. Bound to one product.
class ProductSessionStore {
  ProductSessionStore(this.product, this._vault);

  final WaslaProduct product;
  final Vault _vault;

  String get key => '${product.storageNamespace}.session';

  Future<ProductSession?> load() async {
    final raw = await _vault.read(key);
    if (raw == null) return null;
    try {
      return ProductSession.decodeFor(product, raw);
    } on ForeignProductRejected {
      // A record that is not ours is removed, never used.
      await _vault.delete(key);
      rethrow;
    } on FormatException {
      await _vault.delete(key);
      return null;
    }
  }

  Future<void> save(ProductSession session) async {
    if (session.product != product) {
      throw ForeignProductRejected(
        expected: product,
        found: session.product.id,
      );
    }
    await _vault.write(key, session.encode());
  }

  Future<void> clear() => _vault.delete(key);
}
