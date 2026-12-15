use engine::Envelope;

fn main() {
    let mut letter = Envelope::new(30_u64);
    letter.info_mut().partial_id = Some(7);
    let result = letter.map(|value| value < 100);
    println!(
        "帧号 {:?}，偏暗吗？{}",
        result.info().partial_id,
        result.msg
    );
}
