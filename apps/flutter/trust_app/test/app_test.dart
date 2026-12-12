import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';
import 'package:wasla_trust/src/app.dart';
import 'package:wasla_trust/src/testing.dart';
import 'package:wasla_trust/src/trust_api.dart';

void main() {
  late MemoryVault vault;
  late ProductSessionStore store;
  TrustApi api() => TrustApi(
    ProductApiClient(
      product: WaslaProduct.trust,
      baseUrl: Uri.parse('http://trust.test/'),
      sessions: store,
      httpClient: fakeTrustBackend(
        accounts: {'a@x.sa': 'correct-horse-battery'},
      ),
    ),
  );

  setUp(() {
    vault = MemoryVault();
    store = ProductSessionStore(WaslaProduct.trust, vault);
  });

  testWidgets('login, session persisted under the Trust key, logout', (
    t,
  ) async {
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('email')), 'a@x.sa');
    await t.enterText(
      find.byKey(const Key('password')),
      'correct-horse-battery',
    );
    await t.tap(find.byKey(const Key('submit')));
    await t.pumpAndSettle();
    expect(find.text('الحساب: a@x.sa'), findsOneWidget);
    expect(vault.values.keys, ['wasla.trust.session']);
    expect(find.byKey(const Key('push-status')), findsOneWidget);
    await t.tap(find.byKey(const Key('logout')));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('submit')), findsOneWidget);
    expect(vault.values, isEmpty);
  });

  testWidgets('wrong password shows a classified Arabic error', (t) async {
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('email')), 'a@x.sa');
    await t.enterText(find.byKey(const Key('password')), 'wrong-password-123');
    await t.tap(find.byKey(const Key('submit')));
    await t.pumpAndSettle();
    expect(
      find.text(ApiError(ApiErrorKind.unauthorized).userMessageAr),
      findsOneWidget,
    );
    expect(vault.values, isEmpty);
  });

  testWidgets('a Market session planted in storage is rejected at start', (
    t,
  ) async {
    vault.values[store.key] = ProductSession(
      product: WaslaProduct.market,
      accessToken: 'market-token',
    ).encode();
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('notice')), findsOneWidget);
    expect(find.byKey(const Key('submit')), findsOneWidget);
    expect(vault.values, isEmpty);
  });

  testWidgets('a stored Trust token the backend does not know -> login', (
    t,
  ) async {
    await store.save(
      ProductSession(
        product: WaslaProduct.trust,
        accessToken: 'revoked-token-xxxxxxxxxxxx',
      ),
    );
    await t.pumpWidget(TrustApp(api: api()));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('submit')), findsOneWidget);
    expect(vault.values, isEmpty);
  });

  testWidgets('deep links: own card route opens, other product rejected', (
    t,
  ) async {
    final links = StreamController<Uri>();
    await t.pumpWidget(TrustApp(api: api(), links: links.stream));
    await t.pumpAndSettle();
    links.add(Uri.parse('waslatrust://card/WS-0000000001'));
    await t.pumpAndSettle();
    expect(find.text('WS-0000000001'), findsOneWidget);
    links.add(Uri.parse('waslamovepro://login'));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('foreign-link')), findsOneWidget);
    await links.close();
  });
}
