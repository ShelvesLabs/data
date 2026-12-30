//! History: counts, sums and readings per local day, kept in one segment per month and per
//! year, joined, folded, queried and removed the way the renderer does it.

mod fold;
mod periods;
mod query;
mod records;
mod remove;
mod segments;
mod writer;

pub(crate) use fold::{consolidate, retain};
pub(crate) use query::query_range;
pub(crate) use remove::{merge_history, remove_history};
pub use segments::history_dataset;
pub(crate) use writer::write_parts;
