import 'dart:convert';

import 'errors.dart';
import 'product.dart';

/// A session issued by ONE product's backend. The product tag is part of the
/// persisted record so that a record copied between apps is detectable.
class ProductSession {
  ProductSession({
    required this.product,
    required this.accessToken,
    this.refreshToken,
    this.expiresAt,
    this.subject,
  });

  final WaslaProduct product;
  final String accessToken;
  final String? refreshToken;
  final DateTime? expiresAt;

  /// Product-local account identifier (never a cross-product identity).
  final String? subject;

  bool isExpired(DateTime now) =>
      expiresAt != null && !now.isBefore(expiresAt!);

  String encode() => jsonEncode({
    'v': 1,
    'product': product.id,
    'access_token': accessToken,
    if (refreshToken != null) 'refresh_token': refreshToken,
    if (expiresAt != null) 'expires_at': expiresAt!.toUtc().toIso8601String(),
    if (subject != null) 'subject': subject,
  });

  /// Decodes a stored record and enforces that it belongs to [expected].
  /// Throws [ForeignProductRejected] for another product's (or an untagged)
  /// record and [FormatException] for anything malformed.
  static ProductSession decodeFor(WaslaProduct expected, String raw) {
    final Object? data = jsonDecode(raw);
    if (data is! Map<String, Object?>) {
      throw const FormatException('session record is not an object');
    }
    final found = data['product'];
    if (found is! String || found != expected.id) {
      throw ForeignProductRejected(
        expected: expected,
        found: found is String ? found : null,
      );
    }
    final token = data['access_token'];
    if (data['v'] != 1 || token is! String || token.isEmpty) {
      throw const FormatException('session record is malformed');
    }
    final exp = data['expires_at'];
    return ProductSession(
      product: expected,
      accessToken: token,
      refreshToken: data['refresh_token'] as String?,
      expiresAt: exp is String ? DateTime.parse(exp) : null,
      subject: data['subject'] as String?,
    );
  }
}
