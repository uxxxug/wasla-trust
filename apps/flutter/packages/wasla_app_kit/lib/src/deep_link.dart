import 'errors.dart';
import 'product.dart';

/// A parsed deep link for one product: `<scheme>://<route>/<segments>?<query>`
/// (custom scheme) or `https://<allowedHost>/app/<route>/...` (app links,
/// once the owner provides a verified domain).
class DeepLink {
  DeepLink(this.route, this.segments, this.query);

  final String route;
  final List<String> segments;
  final Map<String, String> query;

  @override
  String toString() => 'DeepLink($route, $segments, $query)';
}

class DeepLinkParser {
  DeepLinkParser(
    this.product, {
    required this.routes,
    this.allowedHttpsHosts = const {},
  });

  final WaslaProduct product;

  /// Routes this app understands. Anything else is rejected.
  final Set<String> routes;

  /// Verified app-link hosts. Empty until the owner provides a domain.
  final Set<String> allowedHttpsHosts;

  /// Returns null for links that are not for this product's app at all;
  /// throws [ForeignProductRejected] for another WASLA product's scheme.
  DeepLink? parse(Uri uri) {
    String? route;
    List<String> rest;
    if (uri.scheme == product.urlScheme) {
      route = uri.host;
      rest = uri.pathSegments.where((s) => s.isNotEmpty).toList();
    } else if (WaslaProduct.values.any((p) => p.urlScheme == uri.scheme)) {
      throw ForeignProductRejected(expected: product, found: uri.scheme);
    } else if (uri.scheme == 'https' && allowedHttpsHosts.contains(uri.host)) {
      final segs = uri.pathSegments.where((s) => s.isNotEmpty).toList();
      if (segs.length < 2 || segs.first != 'app') return null;
      route = segs[1];
      rest = segs.sublist(2);
    } else {
      return null;
    }
    if (!routes.contains(route)) return null;
    return DeepLink(route, rest, uri.queryParameters);
  }
}
