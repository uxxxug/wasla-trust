import 'package:app_links/app_links.dart';
import 'package:material_ui/material_ui.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';

import 'src/app.dart';
import 'src/trust_api.dart';

/// Trust backend base URL, set per build: --dart-define=TRUST_API_BASE=...
const apiBase = String.fromEnvironment(
  'TRUST_API_BASE',
  defaultValue: 'http://127.0.0.1:8090/',
);

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  const product = WaslaProduct.trust;
  final sessions = ProductSessionStore(product, SecureVault(product));
  final api = TrustApi(
    ProductApiClient(
      product: product,
      baseUrl: Uri.parse(apiBase),
      sessions: sessions,
    ),
  );
  runApp(TrustApp(api: api, links: AppLinks().uriLinkStream));
}
