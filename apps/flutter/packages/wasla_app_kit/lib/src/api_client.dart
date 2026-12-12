import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'errors.dart';
import 'product.dart';
import 'session_store.dart';

/// JSON HTTP client for ONE product backend. Attaches that product's session
/// as `Authorization: Bearer`, classifies every failure into [ApiError], and
/// drops the stored session when the backend answers 401.
class ProductApiClient {
  ProductApiClient({
    required this.product,
    required this.baseUrl,
    required this.sessions,
    http.Client? httpClient,
    this.timeout = const Duration(seconds: 15),
  }) : _http = httpClient ?? http.Client() {
    if (sessions.product != product) {
      throw ForeignProductRejected(
        expected: product,
        found: sessions.product.id,
      );
    }
  }

  final WaslaProduct product;
  final Uri baseUrl;
  final ProductSessionStore sessions;
  final Duration timeout;
  final http.Client _http;

  Future<Map<String, Object?>> getJson(String path, {bool auth = true}) =>
      _send('GET', path, auth: auth);

  Future<Map<String, Object?>> postJson(
    String path, {
    Object? body,
    bool auth = true,
  }) => _send('POST', path, body: body, auth: auth);

  Future<Map<String, Object?>> _send(
    String method,
    String path, {
    Object? body,
    required bool auth,
  }) async {
    final request = http.Request(method, baseUrl.resolve(path));
    request.headers['accept'] = 'application/json';
    if (body != null) {
      request.headers['content-type'] = 'application/json';
      request.body = jsonEncode(body);
    }
    if (auth) {
      final session = await sessions.load();
      if (session == null) throw ApiError(ApiErrorKind.unauthorized);
      request.headers['authorization'] = 'Bearer ${session.accessToken}';
    }
    final http.Response response;
    try {
      response = await http.Response.fromStream(
        await _http.send(request).timeout(timeout),
      );
    } on TimeoutException {
      throw ApiError(ApiErrorKind.timeout);
    } on http.ClientException catch (e) {
      throw ApiError(ApiErrorKind.network, message: e.message);
    } on Exception catch (e) {
      // dart:io SocketException etc. (not importable on web)
      throw ApiError(ApiErrorKind.network, message: e.toString());
    }
    final status = response.statusCode;
    Object? decoded;
    if (response.body.isNotEmpty) {
      try {
        decoded = jsonDecode(response.body);
      } on FormatException {
        if (status < 300) {
          throw ApiError(ApiErrorKind.malformedResponse, status: status);
        }
      }
    }
    if (status >= 200 && status < 300) {
      if (decoded == null) return const {};
      if (decoded is Map<String, Object?>) return decoded;
      throw ApiError(ApiErrorKind.malformedResponse, status: status);
    }
    final kind = ApiError.kindForStatus(status);
    if (kind == ApiErrorKind.unauthorized && auth) await sessions.clear();
    throw ApiError(kind, status: status, code: _codeOf(decoded));
  }

  /// Accepts `{code}`, `{error: "X"}` and `{error: {code}}` envelopes.
  static String? _codeOf(Object? body) {
    if (body is! Map) return null;
    final code = body['code'];
    if (code is String) return code;
    final error = body['error'];
    if (error is String) return error;
    if (error is Map && error['code'] is String) return error['code'] as String;
    return null;
  }

  void close() => _http.close();
}
