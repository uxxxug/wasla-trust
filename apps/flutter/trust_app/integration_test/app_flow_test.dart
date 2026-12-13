// On-device UI flow with the platform's REAL secure storage (Keystore,
// Keychain, libsecret, DPAPI, WebCrypto). The backend is the in-memory fake,
// so this proves the app builds, launches, renders, persists and isolates its
// session on the platform — not the backend (see real_backend_test.dart).
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';
import 'package:wasla_trust/src/app.dart';
import 'package:wasla_trust/src/testing.dart';
import 'package:wasla_trust/src/trust_api.dart';

/// `pumpAndSettle` returns as soon as no frame is scheduled. While the app
/// awaits real platform I/O (Keystore/Keychain write after login, read on
/// restart) nothing animates, so it can return before the awaited `setState`.
/// Pump until [finder] matches, bounded; the assertion that follows is unchanged.
Future<void> pumpUntilFound(
  WidgetTester t,
  Finder finder, {
  Duration timeout = const Duration(seconds: 30),
}) async {
  final end = DateTime.now().add(timeout);
  while (finder.evaluate().isEmpty && DateTime.now().isBefore(end)) {
    await t.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  const product = WaslaProduct.trust;
  final vault = SecureVault(product);
  final store = ProductSessionStore(product, vault);
  final backend = fakeTrustBackend(
    accounts: {'a@x.sa': 'correct-horse-battery'},
  );
  TrustApi api() => TrustApi(
    ProductApiClient(
      product: product,
      baseUrl: Uri.parse('http://trust.test/'),
      sessions: store,
      httpClient: backend,
    ),
  );

  testWidgets('login persists in platform secure storage and survives restart', (
    t,
  ) async {
    await store.clear();
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('email')), 'a@x.sa');
    await t.enterText(
      find.byKey(const Key('password')),
      'correct-horse-battery',
    );
    await t.tap(find.byKey(const Key('submit')));
    await t.pumpAndSettle();
    await pumpUntilFound(t, find.byKey(const Key('account-email')));
    expect(find.byKey(const Key('account-email')), findsOneWidget);

    final raw = await vault.read(store.key);
    expect(
      raw,
      isNotNull,
      reason: 'session must be in platform secure storage',
    );
    expect(ProductSession.decodeFor(product, raw!).subject, 'acc-a@x.sa');

    // "Restart": a fresh widget tree reads the session back from the platform.
    await t.pumpWidget(const SizedBox());
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    await pumpUntilFound(t, find.byKey(const Key('account-email')));
    expect(find.byKey(const Key('account-email')), findsOneWidget);

    await t.tap(find.byKey(const Key('logout')));
    await t.pumpAndSettle();
    expect(await vault.read(store.key), isNull);
  });

  testWidgets('a Move Pro session planted in platform storage is rejected', (
    t,
  ) async {
    await vault.write(
      store.key,
      ProductSession(
        product: WaslaProduct.movePro,
        accessToken: 'mp-token',
      ).encode(),
    );
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('notice')), findsOneWidget);
    expect(find.byKey(const Key('submit')), findsOneWidget);
    expect(await vault.read(store.key), isNull);
  });
}
