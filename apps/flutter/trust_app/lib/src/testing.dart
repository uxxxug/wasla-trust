import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// In-memory stand-in for the Trust account API, used by widget tests and by
/// the portable integration test (all platforms, including web). It is NOT
/// evidence about the real backend; `integration_test/real_backend_test.dart`
/// is.
MockClient fakeTrustBackend({Map<String, String>? accounts}) {
  final users = accounts ?? <String, String>{};
  final tokens = <String, String>{};
  var n = 0;
  http.Response json(int status, Object body) => http.Response(
    jsonEncode(body),
    status,
    headers: {'content-type': 'application/json'},
  );
  Map<String, Object?> grant(String email) {
    final token = 'trust-token-${++n}-abcdefghijklmnopqrstuvwxyz';
    tokens[token] = email;
    return {
      'token': token,
      'expires_at': '2099-01-01T00:00:00.000Z',
      'account': {'account_id': 'acc-$email', 'email': email},
    };
  }

  return MockClient((r) async {
    final auth = r.headers['authorization'];
    final token = auth?.startsWith('Bearer ') == true
        ? auth!.substring(7)
        : null;
    switch ('${r.method} ${r.url.path}') {
      case 'POST /v1/auth/register':
        final b = jsonDecode(r.body) as Map;
        if (users.containsKey(b['email'])) {
          return json(409, {'code': 'EMAIL_TAKEN'});
        }
        if ((b['password'] as String).length < 12) {
          return json(400, {'code': 'WEAK_PASSWORD'});
        }
        users[b['email'] as String] = b['password'] as String;
        return json(201, grant(b['email'] as String));
      case 'POST /v1/auth/login':
        final b = jsonDecode(r.body) as Map;
        if (users[b['email']] != b['password']) {
          return json(401, {'code': 'INVALID_CREDENTIALS'});
        }
        return json(200, grant(b['email'] as String));
      case 'GET /v1/auth/session':
        final email = tokens[token];
        if (email == null) return json(401, {'code': 'UNAUTHENTICATED'});
        return json(200, {
          'session_id': 's',
          'expires_at': '2099-01-01T00:00:00.000Z',
          'account': {'account_id': 'acc-$email', 'email': email},
        });
      case 'POST /v1/auth/logout':
        tokens.remove(token);
        return http.Response('', 204);
    }
    return json(404, {'code': 'NOT_FOUND'});
  });
}
