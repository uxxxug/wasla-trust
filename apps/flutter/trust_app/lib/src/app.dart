import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:wasla_app_kit/wasla_app_kit.dart';

import 'trust_api.dart';

final deepLinks = DeepLinkParser(WaslaProduct.trust, routes: {'login', 'card'});

class TrustApp extends StatefulWidget {
  const TrustApp({super.key, required this.api, this.links});

  final TrustApi api;

  /// Incoming deep links (app_links in production, a controller in tests).
  final Stream<Uri>? links;

  @override
  State<TrustApp> createState() => _TrustAppState();
}

class _TrustAppState extends State<TrustApp> {
  final _nav = GlobalKey<NavigatorState>();
  final _messenger = GlobalKey<ScaffoldMessengerState>();
  StreamSubscription<Uri>? _sub;

  @override
  void initState() {
    super.initState();
    _sub = widget.links?.listen(_onLink);
  }

  void _onLink(Uri uri) {
    try {
      final link = deepLinks.parse(uri);
      if (link == null) return;
      if (link.route == 'card' && link.segments.isNotEmpty) {
        _nav.currentState?.push(
          MaterialPageRoute(
            builder: (_) => CardScreen(code: link.segments.first),
          ),
        );
      }
    } on ForeignProductRejected {
      _messenger.currentState?.showSnackBar(
        const SnackBar(
          key: Key('foreign-link'),
          content: Text('هذا الرابط يخصّ تطبيقًا آخر من وصلة.'),
        ),
      );
    }
  }

  @override
  void dispose() {
    _sub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'وصلة ثقة',
      navigatorKey: _nav,
      scaffoldMessengerKey: _messenger,
      debugShowCheckedModeBanner: false,
      locale: const Locale('ar'),
      supportedLocales: const [Locale('ar')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      builder: (context, child) =>
          Directionality(textDirection: TextDirection.rtl, child: child!),
      theme: ThemeData(colorSchemeSeed: const Color(0xFF0E6B5C)),
      home: Gate(api: widget.api),
    );
  }
}

/// Decides between login and home by asking the Trust backend, not by
/// trusting whatever is in local storage.
class Gate extends StatefulWidget {
  const Gate({super.key, required this.api});
  final TrustApi api;
  @override
  State<Gate> createState() => _GateState();
}

class _GateState extends State<Gate> {
  TrustAccount? _account;
  bool _checking = true;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _check();
  }

  Future<void> _check() async {
    setState(() => _checking = true);
    TrustAccount? account;
    String? notice;
    try {
      if (await widget.api.sessions.load() != null) {
        account = await widget.api.current();
      }
    } on ForeignProductRejected {
      notice = 'تم رفض جلسة لا تخصّ وصلة ثقة.';
    } on ApiError catch (e) {
      if (e.kind != ApiErrorKind.unauthorized) notice = e.userMessageAr;
    }
    if (!mounted) return;
    setState(() {
      _account = account;
      _notice = notice;
      _checking = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_checking) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    final account = _account;
    if (account == null) {
      return LoginScreen(
        api: widget.api,
        notice: _notice,
        onSignedIn: (a) => setState(() => _account = a),
      );
    }
    return HomeScreen(
      api: widget.api,
      account: account,
      onSignedOut: () => setState(() => _account = null),
    );
  }
}

class LoginScreen extends StatefulWidget {
  const LoginScreen({
    super.key,
    required this.api,
    required this.onSignedIn,
    this.notice,
  });
  final TrustApi api;
  final ValueChanged<TrustAccount> onSignedIn;
  final String? notice;
  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _name = TextEditingController();
  bool _register = false;
  bool _busy = false;
  String? _error;

  Future<void> _submit() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final account = _register
          ? await widget.api.register(
              _email.text.trim(),
              _password.text,
              _name.text.trim(),
            )
          : await widget.api.login(_email.text.trim(), _password.text);
      widget.onSignedIn(account);
    } on ApiError catch (e) {
      setState(() => _error = e.userMessageAr);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('وصلة ثقة — الدخول')),
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: [
          if (widget.notice != null)
            Text(widget.notice!, key: const Key('notice')),
          TextField(
            key: const Key('email'),
            controller: _email,
            decoration: const InputDecoration(labelText: 'البريد الإلكتروني'),
          ),
          TextField(
            key: const Key('password'),
            controller: _password,
            obscureText: true,
            decoration: const InputDecoration(labelText: 'كلمة المرور'),
          ),
          if (_register)
            TextField(
              key: const Key('display-name'),
              controller: _name,
              decoration: const InputDecoration(labelText: 'الاسم الظاهر'),
            ),
          const SizedBox(height: 16),
          if (_error != null)
            Text(
              _error!,
              key: const Key('error'),
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          FilledButton(
            key: const Key('submit'),
            onPressed: _busy ? null : _submit,
            child: Text(_register ? 'إنشاء حساب' : 'دخول'),
          ),
          TextButton(
            key: const Key('toggle-mode'),
            onPressed: () => setState(() => _register = !_register),
            child: Text(_register ? 'لديّ حساب' : 'حساب جديد'),
          ),
        ],
      ),
    );
  }
}

class HomeScreen extends StatelessWidget {
  const HomeScreen({
    super.key,
    required this.api,
    required this.account,
    required this.onSignedOut,
  });
  final TrustApi api;
  final TrustAccount account;
  final VoidCallback onSignedOut;

  @override
  Widget build(BuildContext context) {
    final push = PushConfig.fromEnvironment().readiness;
    return Scaffold(
      appBar: AppBar(title: const Text('وصلة ثقة')),
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: [
          Text('الحساب: ${account.email}', key: const Key('account-email')),
          Text('المعرّف المحلي: ${account.accountId}'),
          const SizedBox(height: 12),
          Text(
            push == PushReadiness.configured
                ? 'الإشعارات الفورية مفعّلة'
                : 'الإشعارات الفورية غير مهيّأة (تحتاج بيانات اعتماد المالك)',
            key: const Key('push-status'),
          ),
          const SizedBox(height: 24),
          OutlinedButton(
            key: const Key('logout'),
            onPressed: () async {
              try {
                await api.logout();
              } on ApiError {
                // Local session is cleared regardless (see TrustApi.logout).
              }
              onSignedOut();
            },
            child: const Text('خروج'),
          ),
        ],
      ),
    );
  }
}

class CardScreen extends StatelessWidget {
  const CardScreen({super.key, required this.code});
  final String code;
  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('بطاقة')),
    body: Center(child: Text(code, key: const Key('card-code'))),
  );
}
