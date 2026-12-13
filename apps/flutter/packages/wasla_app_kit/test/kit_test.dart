import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';

ProductSession s(WaslaProduct p, [String t = 'tok-123']) =>
    ProductSession(product: p, accessToken: t, subject: 'acc-1');

void main() {
  group('product isolation', () {
    test('each product has a distinct scheme and storage namespace', () {
      final schemes = WaslaProduct.values.map((p) => p.urlScheme).toSet();
      final ns = WaslaProduct.values.map((p) => p.storageNamespace).toSet();
      expect(schemes.length, 3);
      expect(ns.length, 3);
    });

    test(
      'a session record from another product is rejected and removed',
      () async {
        final vault = MemoryVault();
        final market = ProductSessionStore(WaslaProduct.market, vault);
        final trust = ProductSessionStore(WaslaProduct.trust, vault);
        // Simulate a Market record copied under the Trust key.
        vault.values[trust.key] = s(WaslaProduct.market).encode();
        await expectLater(trust.load(), throwsA(isA<ForeignProductRejected>()));
        expect(vault.values.containsKey(trust.key), isFalse);
        expect(await market.load(), isNull);
      },
    );

    test('an untagged record is rejected', () async {
      final vault = MemoryVault();
      final store = ProductSessionStore(WaslaProduct.movePro, vault);
      vault.values[store.key] = jsonEncode({'v': 1, 'access_token': 'x'});
      await expectLater(store.load(), throwsA(isA<ForeignProductRejected>()));
    });

    test('saving another product session is refused', () async {
      final store = ProductSessionStore(WaslaProduct.trust, MemoryVault());
      await expectLater(
        store.save(s(WaslaProduct.movePro)),
        throwsA(isA<ForeignProductRejected>()),
      );
    });

    test('stores of different products never see each other', () async {
      final vault = MemoryVault();
      final a = ProductSessionStore(WaslaProduct.movePro, vault);
      final b = ProductSessionStore(WaslaProduct.market, vault);
      await a.save(s(WaslaProduct.movePro, 'mp'));
      expect(await b.load(), isNull);
      expect((await a.load())!.accessToken, 'mp');
    });

    test('client refuses a session store of another product', () {
      expect(
        () => ProductApiClient(
          product: WaslaProduct.trust,
          baseUrl: Uri.parse('http://x/'),
          sessions: ProductSessionStore(WaslaProduct.market, MemoryVault()),
        ),
        throwsA(isA<ForeignProductRejected>()),
      );
    });

    test('malformed record is dropped, not used', () async {
      final vault = MemoryVault();
      final store = ProductSessionStore(WaslaProduct.trust, vault);
      vault.values[store.key] = '{"v":1,"product":"trust"}';
      expect(await store.load(), isNull);
      expect(vault.values, isEmpty);
    });

    test('expiry', () {
      final x = ProductSession(
        product: WaslaProduct.trust,
        accessToken: 't',
        expiresAt: DateTime.utc(2026, 1, 1),
      );
      expect(x.isExpired(DateTime.utc(2026, 1, 1)), isTrue);
      expect(x.isExpired(DateTime.utc(2025, 12, 31)), isFalse);
      final round = ProductSession.decodeFor(WaslaProduct.trust, x.encode());
      expect(round.expiresAt, DateTime.utc(2026, 1, 1));
    });
  });

  group('api client', () {
    late MemoryVault vault;
    late ProductSessionStore store;
    setUp(() {
      vault = MemoryVault();
      store = ProductSessionStore(WaslaProduct.trust, vault);
    });

    ProductApiClient client(
      MockClientHandler h, {
      Duration timeout = const Duration(seconds: 5),
    }) => ProductApiClient(
      product: WaslaProduct.trust,
      baseUrl: Uri.parse('http://api.test/'),
      sessions: store,
      httpClient: MockClient(h),
      timeout: timeout,
    );

    test('attaches bearer of its own product', () async {
      await store.save(s(WaslaProduct.trust, 'abc'));
      String? seen;
      final c = client((r) async {
        seen = r.headers['authorization'];
        return http.Response('{"ok":true}', 200);
      });
      expect(await c.getJson('/v1/auth/session'), {'ok': true});
      expect(seen, 'Bearer abc');
    });

    test('no session -> unauthorized without a request', () async {
      var calls = 0;
      final c = client((r) async {
        calls++;
        return http.Response('{}', 200);
      });
      await expectLater(
        c.getJson('/x'),
        throwsA(
          isA<ApiError>().having(
            (e) => e.kind,
            'kind',
            ApiErrorKind.unauthorized,
          ),
        ),
      );
      expect(calls, 0);
    });

    test(
      '401 clears the stored session and surfaces the server code',
      () async {
        await store.save(s(WaslaProduct.trust));
        final c = client(
          (r) async => http.Response('{"code":"SESSION_INVALID"}', 401),
        );
        await expectLater(
          c.getJson('/x'),
          throwsA(
            isA<ApiError>()
                .having((e) => e.kind, 'kind', ApiErrorKind.unauthorized)
                .having((e) => e.code, 'code', 'SESSION_INVALID'),
          ),
        );
        expect(await store.load(), isNull);
      },
    );

    final cases = <int, ApiErrorKind>{
      400: ApiErrorKind.validation,
      403: ApiErrorKind.forbidden,
      404: ApiErrorKind.notFound,
      409: ApiErrorKind.conflict,
      422: ApiErrorKind.validation,
      429: ApiErrorKind.rateLimited,
      500: ApiErrorKind.server,
      503: ApiErrorKind.unavailable,
    };
    cases.forEach((status, kind) {
      test('status $status -> $kind', () async {
        final c = client(
          (r) async => http.Response('{"error":{"code":"E$status"}}', status),
        );
        await expectLater(
          c.postJson('/x', body: {'a': 1}, auth: false),
          throwsA(
            isA<ApiError>()
                .having((e) => e.kind, 'kind', kind)
                .having((e) => e.code, 'code', 'E$status'),
          ),
        );
      });
    });

    test('network failure', () async {
      final c = client((r) async => throw http.ClientException('down'));
      await expectLater(
        c.getJson('/x', auth: false),
        throwsA(
          isA<ApiError>().having((e) => e.kind, 'kind', ApiErrorKind.network),
        ),
      );
    });

    test('timeout', () async {
      final c = client(
        (r) => Completer<http.Response>().future,
        timeout: const Duration(milliseconds: 50),
      );
      await expectLater(
        c.getJson('/x', auth: false),
        throwsA(
          isA<ApiError>().having((e) => e.kind, 'kind', ApiErrorKind.timeout),
        ),
      );
    });

    test('malformed 2xx body', () async {
      final c = client((r) async => http.Response('not json', 200));
      await expectLater(
        c.getJson('/x', auth: false),
        throwsA(
          isA<ApiError>().having(
            (e) => e.kind,
            'kind',
            ApiErrorKind.malformedResponse,
          ),
        ),
      );
      final c2 = client((r) async => http.Response('[1]', 200));
      await expectLater(
        c2.getJson('/x', auth: false),
        throwsA(
          isA<ApiError>().having(
            (e) => e.kind,
            'kind',
            ApiErrorKind.malformedResponse,
          ),
        ),
      );
    });

    test('every kind has an Arabic message', () {
      for (final k in ApiErrorKind.values) {
        expect(ApiError(k).userMessageAr, isNotEmpty);
      }
    });
  });

  group('deep links', () {
    final p = DeepLinkParser(
      WaslaProduct.trust,
      routes: {'card', 'login'},
      allowedHttpsHosts: {'trust.example'},
    );

    test('own scheme', () {
      final l = p.parse(Uri.parse('waslatrust://card/WS-1?x=1'))!;
      expect(l.route, 'card');
      expect(l.segments, ['WS-1']);
      expect(l.query, {'x': '1'});
    });
    test('another product scheme is rejected', () {
      expect(
        () => p.parse(Uri.parse('waslamarket://card/1')),
        throwsA(isA<ForeignProductRejected>()),
      );
      expect(
        () => p.parse(Uri.parse('waslamovepro://login')),
        throwsA(isA<ForeignProductRejected>()),
      );
    });
    test('unknown route and unverified host are ignored', () {
      expect(p.parse(Uri.parse('waslatrust://admin')), isNull);
      expect(p.parse(Uri.parse('https://evil.example/app/card/1')), isNull);
      expect(p.parse(Uri.parse('https://trust.example/app/card/1'))!.segments, [
        '1',
      ]);
    });
  });

  test('push is not configured without credentials', () {
    expect(const PushConfig().readiness, PushReadiness.notConfigured);
    expect(
      const PushConfig(fcmSenderId: '1').readiness,
      PushReadiness.configured,
    );
    expect(PushConfig.fromEnvironment().readiness, PushReadiness.notConfigured);
  });
}
