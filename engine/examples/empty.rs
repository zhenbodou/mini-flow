use engine::Graph;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut graph = Graph::default();
    assert!(graph.input("in").is_none());
    let handle = graph.start();
    let result = handle.await?;
    result?;
    println!("没有待完成的任务");
    Ok(())
}
