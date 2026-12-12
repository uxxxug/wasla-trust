// Against a REAL Trust backend (src/http/main.ts on PostgreSQL), when
// --dart-define=TRUST_E2E_BASE=http://host:port/ is given. With
// --dart-define=TRUST_E2E_REQUIRED=1 a missing base URL is a failure, so a
// green CI run can never be a silent skip.
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';
import 'package:wasla_trust/src/trust_api.dart';

const base = String.fromEnvironment('TRUST_E2E_BASE');
const required = String.fromEnvironment('TRUST_E2E_REQUIRED') == '1';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  if (base.isEmpty) {
    test('real Trust backend configured', () {
      if (required) fail('TRUST_E2E_REQUIRED=1 but TRUST_E2E_BASE is empty');
      markTestSkipped('TRUST_E2E_BASE not set (not required here)');
    });
    return;
  }

  final rnd = Random.secure();
  String id() =>
      List.generate(12, (_) => rnd.nextInt(36).toRadixString(36)).join();

  ProductApiClient client(ProductSessionStore s) => ProductApiClient(
    product: WaslaProduct.trust,
    baseUrl: Uri.parse(base),
    sessions: s,
  );

  test('register -> session -> logout -> token dead (real backend)', () async {
    final store = ProductSessionStore(WaslaProduct.trust, MemoryVault());
    final api = TrustApi(client(store));
    final email = 'app-e2e-${id()}@example.test';
    final acc = await api.register(
      email,
      'correct-horse-battery-${id()}',
      'E2E',
    );
    expect(acc.email, email);
    final token = (await store.load())!.accessToken;
    expect((await api.current()).accountId, acc.accountId);
    await api.logout();
    // Re-plant the revoked token: the real backend must refuse it.
    await store.save(
      ProductSession(product: WaslaProduct.trust, accessToken: token),
    );
    await expectLater(
      api.current(),
      throwsA(
        isA<ApiError>().having(
          (e) => e.kind,
          'kind',
          ApiErrorKind.unauthorized,
        ),
      ),
    );
    expect(await store.load(), isNull);
  });

  test('wrong password is 401 INVALID_CREDENTIALS (real backend)', () async {
    final store = ProductSessionStore(WaslaProduct.trust, MemoryVault());
    final api = TrustApi(client(store));
    final email = 'app-e2e-${id()}@example.test';
    await api.register(email, 'correct-horse-battery-${id()}', 'E2E');
    await expectLater(
      api.login(email, 'not-the-password-${id()}'),
      throwsA(
        isA<ApiError>()
            .having((e) => e.kind, 'kind', ApiErrorKind.unauthorized)
            .having((e) => e.code, 'code', 'INVALID_CREDENTIALS'),
      ),
    );
  });

  // Owner decision: no session sharing between products. Tokens minted by
  // Move Pro (JWT-style access token) or Market (opaque 32-byte token) are
  // presented to the real Trust backend as Bearer and must be refused.
  final foreign = <String, String>{
    'Move Pro access token (JWT shape)': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZzoxMjMiLCJhdWQiOiJtb3ZlX3BybyJ9.c2lnbmF0dXJlLXRlc3Q',
    'Market session token (opaque 32 bytes)':
        'mkt_${List.generate(43, (_) => 'abcdefghijklmnopqrstuvwxyz0123456789'[rnd.nextInt(36)]).join()}',
  };
  foreign.forEach((label, token) {
    test('$label is rejected by the real Trust backend', () async {
      // Simulate the token arriving in this app (it is tagged as Trust so the
      // client-side guard does not stop it; the SERVER must refuse it).
      final store = ProductSessionStore(WaslaProduct.trust, MemoryVault());
      await store.save(
        ProductSession(product: WaslaProduct.trust, accessToken: token),
      );
      await expectLater(
        TrustApi(client(store)).current(),
        throwsA(
          isA<ApiError>()
              .having((e) => e.kind, 'kind', ApiErrorKind.unauthorized)
              .having((e) => e.status, 'status', 401),
        ),
      );
    });
  });
}
