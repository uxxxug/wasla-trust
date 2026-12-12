/// Shared *technical* building blocks for the three WASLA product apps
/// (Move Pro, Market, Trust).
///
/// Owner decision (2026-12-13): each product has its own identity, accounts,
/// sessions and permissions. This package therefore shares code, never state:
/// every store, client and deep-link parser is bound to exactly one
/// [WaslaProduct] and refuses anything that belongs to another product.
library;

export 'src/api_client.dart';
export 'src/deep_link.dart';
export 'src/errors.dart';
export 'src/notifications.dart';
export 'src/product.dart';
export 'src/session.dart';
export 'src/session_store.dart';
export 'src/vault.dart';
