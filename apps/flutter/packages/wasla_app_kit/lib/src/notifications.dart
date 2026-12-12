/// Push notification readiness. Real push needs per-product credentials the
/// owner has not provided (FCM project + google-services files, APNs key,
/// Windows/Linux have no store push here). The app shows this status instead
/// of pretending push works.
enum PushReadiness { notConfigured, configured }

class PushConfig {
  const PushConfig({this.fcmSenderId, this.apnsTeamId});

  final String? fcmSenderId;
  final String? apnsTeamId;

  /// Read from --dart-define at build time; empty by default.
  factory PushConfig.fromEnvironment() => const PushConfig(
    fcmSenderId: bool.hasEnvironment('WASLA_FCM_SENDER_ID')
        ? String.fromEnvironment('WASLA_FCM_SENDER_ID')
        : null,
    apnsTeamId: bool.hasEnvironment('WASLA_APNS_TEAM_ID')
        ? String.fromEnvironment('WASLA_APNS_TEAM_ID')
        : null,
  );

  PushReadiness get readiness =>
      (fcmSenderId?.isNotEmpty ?? false) || (apnsTeamId?.isNotEmpty ?? false)
      ? PushReadiness.configured
      : PushReadiness.notConfigured;
}

/// In-app notification inbox item (works on every platform without push).
class InAppNotice {
  InAppNotice(this.title, this.body, this.at);
  final String title;
  final String body;
  final DateTime at;
}
