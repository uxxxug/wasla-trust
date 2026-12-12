import 'package:wasla_app_kit/wasla_app_kit.dart';

/// Trust's own account API (TR-8): opaque Bearer sessions issued by the Trust
/// backend only. No Core, Market or Move Pro credential is accepted here.
class TrustApi {
  TrustApi(this.client);

  final ProductApiClient client;

  ProductSessionStore get sessions => client.sessions;

  Future<TrustAccount> login(String email, String password) async {
    final body = await client.postJson(
      '/v1/auth/login',
      body: {'email': email, 'password': password},
      auth: false,
    );
    return _keep(body);
  }

  Future<TrustAccount> register(
    String email,
    String password,
    String displayName,
  ) async {
    final body = await client.postJson(
      '/v1/auth/register',
      body: {'email': email, 'password': password, 'display_name': displayName},
      auth: false,
    );
    return _keep(body);
  }

  /// Asks the Trust backend whether the stored session is still valid.
  Future<TrustAccount> current() async {
    final body = await client.getJson('/v1/auth/session');
    return TrustAccount.fromJson(body);
  }

  Future<void> logout() async {
    try {
      await client.postJson('/v1/auth/logout');
    } finally {
      await sessions.clear();
    }
  }

  Future<TrustAccount> _keep(Map<String, Object?> body) async {
    final token = body['token'];
    if (token is! String || token.isEmpty) {
      throw ApiError(ApiErrorKind.malformedResponse);
    }
    final account = TrustAccount.fromJson(body);
    await sessions.save(
      ProductSession(
        product: WaslaProduct.trust,
        accessToken: token,
        expiresAt: account.expiresAt,
        subject: account.accountId,
      ),
    );
    return account;
  }
}

class TrustAccount {
  TrustAccount({required this.accountId, required this.email, this.expiresAt});

  final String accountId;
  final String email;
  final DateTime? expiresAt;

  factory TrustAccount.fromJson(Map<String, Object?> body) {
    final account = body['account'];
    if (account is! Map || account['account_id'] is! String) {
      throw ApiError(ApiErrorKind.malformedResponse);
    }
    final exp = body['expires_at'];
    return TrustAccount(
      accountId: account['account_id'] as String,
      email: (account['email'] as String?) ?? '',
      expiresAt: exp is String ? DateTime.tryParse(exp) : null,
    );
  }
}
