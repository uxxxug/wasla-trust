/// The three independent WASLA products. Core is a link layer, not an app.
enum WaslaProduct {
  movePro('move_pro', 'waslamovepro'),
  market('market', 'waslamarket'),
  trust('trust', 'waslatrust');

  const WaslaProduct(this.id, this.urlScheme);

  /// Stable identifier written into every persisted session record.
  final String id;

  /// Custom URL scheme owned by this product's app (one scheme per app).
  final String urlScheme;

  /// Namespace for every key this product's app writes to secure storage.
  String get storageNamespace => 'wasla.$id';

  static WaslaProduct? fromId(String? id) {
    for (final p in WaslaProduct.values) {
      if (p.id == id) return p;
    }
    return null;
  }
}
