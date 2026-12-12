import 'product.dart';

/// Classified failure of a call to a product backend. UI code switches on
/// [kind]; [code] carries the server's machine-readable error code if any.
enum ApiErrorKind {
  network,
  timeout,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  validation,
  rateLimited,
  unavailable,
  server,
  malformedResponse,
}

class ApiError implements Exception {
  ApiError(this.kind, {this.status, this.code, this.message});

  final ApiErrorKind kind;
  final int? status;
  final String? code;
  final String? message;

  /// Maps an HTTP status to a kind. Unknown 4xx are validation errors,
  /// unknown 5xx are server errors.
  static ApiErrorKind kindForStatus(int status) {
    switch (status) {
      case 400:
      case 422:
        return ApiErrorKind.validation;
      case 401:
        return ApiErrorKind.unauthorized;
      case 403:
        return ApiErrorKind.forbidden;
      case 404:
        return ApiErrorKind.notFound;
      case 409:
        return ApiErrorKind.conflict;
      case 429:
        return ApiErrorKind.rateLimited;
      case 502:
      case 503:
      case 504:
        return ApiErrorKind.unavailable;
    }
    return status >= 500 ? ApiErrorKind.server : ApiErrorKind.validation;
  }

  /// Short Arabic message suitable for a snackbar. Never includes server text
  /// verbatim (it may contain internals).
  String get userMessageAr {
    switch (kind) {
      case ApiErrorKind.network:
        return 'تعذّر الاتصال بالخادم. تحقّق من الشبكة.';
      case ApiErrorKind.timeout:
        return 'انتهت مهلة الطلب. حاول مرة أخرى.';
      case ApiErrorKind.unauthorized:
        return 'انتهت الجلسة أو بيانات الدخول غير صحيحة.';
      case ApiErrorKind.forbidden:
        return 'ليست لديك صلاحية لهذا الإجراء.';
      case ApiErrorKind.notFound:
        return 'العنصر غير موجود.';
      case ApiErrorKind.conflict:
        return 'تعارض مع حالة حالية. حدّث الصفحة.';
      case ApiErrorKind.validation:
        return 'البيانات المدخلة غير مقبولة.';
      case ApiErrorKind.rateLimited:
        return 'محاولات كثيرة. انتظر قليلًا.';
      case ApiErrorKind.unavailable:
        return 'الخدمة غير متاحة الآن.';
      case ApiErrorKind.server:
        return 'خطأ في الخادم.';
      case ApiErrorKind.malformedResponse:
        return 'استجابة غير متوقعة من الخادم.';
    }
  }

  @override
  String toString() => 'ApiError($kind, status: $status, code: $code)';
}

/// Raised when a session, token or deep link that belongs to another product
/// reaches this product's app. It is never silently accepted.
class ForeignProductRejected implements Exception {
  ForeignProductRejected({required this.expected, required this.found});

  final WaslaProduct expected;
  final String? found;

  @override
  String toString() =>
      'ForeignProductRejected(expected: ${expected.id}, found: $found)';
}
